// Продажи Актау со скидкой 20% и больше (владелец 18.12.2026): по каждому такому чеку владельцу лично в бот-помощник уходит всё про чек —
// номер, время, продавец, покупатель, оплата и все позиции; позиции со скидкой от 20% — с фото из МойСклад.
// Проверка по расписанию (pg_cron) каждые 10 минут; позиция уведомляется один раз (таблица discount_alerts).
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { sendCoachPhotos, telegramTransport } from "@/lib/coach/bot";
import { fetchClientBasic, fetchProductPhoto, fetchRetailDemandsForDate, type PositionRow, type RetailDemand } from "@/lib/moysklad";
import { inCity } from "@/lib/bonus/dailyBonus";
import { almatyTime } from "@/lib/coach/certificates";
import { escapeHtml } from "@/lib/telegram";
import { shortPerson } from "@/lib/personName";
import { trim2Ru } from "@/lib/numFormat";
import { getErrorMessage } from "@/lib/errors";

export const DISCOUNT_FROM = 20; // %

// Скидки в магазине (владелец 18.12.2026): 10% на любой товар; на отдельных товарах 20% и 50%; фиксированные цены (15 900 ₸, обувь 14 900 ₸) — это цена в карточке, не скидка.
// Скидка на конкретный товар от 20% — ровно 20% или 50% (допуск на округление 0,6 п.п.). Любая другая (например, 30%) — скидка на весь чек, её не учитываем.
// Скидка на чек раскладывается по позициям неровно (29,1% / 30,8% / 32%), поэтому с «ровными» 20 и 50 не спутать.
const ITEM_DISCOUNTS = [20, 50];
const TOLERANCE = 0.6;
export const isItemDiscount = (p: PositionRow): boolean => ITEM_DISCOUNTS.some((v) => Math.abs((p.discount ?? 0) - v) <= TOLERANCE);

const rub = (kopecks: number) => `${trim2Ru(kopecks / 100)} ₸`;
const pctText = (d: number) => `${trim2Ru(Math.round(d * 10) / 10)}%`;
const dmy = (ymd: string) => `${ymd.slice(8, 10)}.${ymd.slice(5, 7)}.${ymd.slice(0, 4)}`;

// Сумма позиции после скидки, копейки.
const paid = (p: PositionRow) => (p.price ?? 0) * (p.quantity ?? 0) * (1 - (p.discount ?? 0) / 100);

type DiscountCheck = { demand: RetailDemand; big: PositionRow[]; rest: PositionRow[]; earlier: number };

// Чеки Актау за торговый день, где есть позиция со скидкой на товар от 20%; уже сообщённые позиции в big не попадают.
export async function findDiscountChecks(date: string): Promise<DiscountCheck[]> {
  const demands = (await fetchRetailDemandsForDate(date)).filter((d) => inCity(d, "point_1", date));
  const candidates = demands.filter((d) => (d.positions?.rows ?? []).some(isItemDiscount));
  if (candidates.length === 0) return [];
  const ids = candidates.flatMap((d) => (d.positions?.rows ?? []).map((p) => p.id).filter((x): x is string => !!x));
  const { data, error } = await supabaseAdmin.from("discount_alerts").select("position_id").in("position_id", ids);
  if (error) throw error;
  const known = new Set((data ?? []).map((r) => r.position_id as string));
  const out: DiscountCheck[] = [];
  for (const demand of candidates) {
    const rows = demand.positions?.rows ?? [];
    const isBig = isItemDiscount;
    const big = rows.filter((p) => isBig(p) && !(p.id && known.has(p.id)));
    if (big.length === 0) continue;
    out.push({ demand, big, rest: rows.filter((p) => !big.includes(p)), earlier: rows.filter((p) => isBig(p) && p.id && known.has(p.id)).length });
  }
  return out;
}

const positionLine = (p: PositionRow) => (p.discount ?? 0) > 0 ? `${escapeHtml(p.assortment?.name ?? "—")}\n${p.quantity ?? 0} шт · ${rub(p.price ?? 0)} − ${pctText(p.discount ?? 0)} = ${rub(paid(p))}` : `${escapeHtml(p.assortment?.name ?? "—")}\n${p.quantity ?? 0} шт · ${rub(p.price ?? 0)}`;

export async function buildDiscountMessage(c: DiscountCheck): Promise<string> {
  const d = c.demand;
  const rows = d.positions?.rows ?? [];
  const full = rows.reduce((a, p) => a + (p.price ?? 0) * (p.quantity ?? 0), 0);
  const sum = d.sum ?? 0;
  const lines = [`🏷 <b>Скидка на товар от ${DISCOUNT_FROM}% · Актау</b>`, "", `Чек ${escapeHtml(d.name ?? "—")} · ${dmy(d.moment.slice(0, 10))}, ${almatyTime(d.moment)}`, `Продавец: ${escapeHtml(shortPerson(d.owner?.name ?? "—"))}`];
  const agentId = d.agent?.meta?.href?.split("/").pop()?.split("?")[0];
  const client = agentId ? await fetchClientBasic(agentId).catch(() => null) : null;
  if (client && (client.name || client.phone)) lines.push(`Покупатель: ${escapeHtml([client.name, client.phone].filter(Boolean).join(" · "))}`);
  const pay = [d.cashSum ? `нал ${rub(d.cashSum)}` : "", d.noCashSum ? `безнал ${rub(d.noCashSum)}` : ""].filter(Boolean).join(", ");
  lines.push(`Оплата: ${pay || "—"}`);
  if (d.description?.trim()) lines.push(`Комментарий: ${escapeHtml(d.description.trim())}`);
  lines.push("", `Сумма чека: <b>${rub(sum)}</b>`, `Без скидок было бы ${rub(full)} — скидка ${rub(full - sum)} (${pctText(full > 0 ? ((full - sum) / full) * 100 : 0)})`);
  lines.push("", `<b>Со скидкой от ${DISCOUNT_FROM}%:</b>`);
  for (const p of c.big) lines.push("", positionLine(p));
  if (c.earlier > 0) lines.push("", `<i>Ещё ${c.earlier} такая позиция чека уже была в прошлом сообщении.</i>`);
  if (c.rest.length > 0) {
    lines.push("", "<b>Остальное в чеке:</b>");
    for (const p of c.rest) lines.push("", positionLine(p));
  }
  return lines.join("\n");
}

// Фото позиций со скидкой от 20%: у кого есть в МойСклад; подпись — название и скидка. Без фото — список названий.
export async function discountPhotos(c: DiscountCheck): Promise<{ photos: { bytes: Uint8Array; caption: string }[]; without: string[] }> {
  const photos: { bytes: Uint8Array; caption: string }[] = [];
  const without: string[] = [];
  for (const p of c.big) {
    const href = p.assortment?.images?.meta?.size ? p.assortment.images.meta.href : undefined;
    const bytes = href ? await fetchProductPhoto(href).catch(() => null) : null;
    if (bytes) photos.push({ bytes, caption: `${escapeHtml(p.assortment?.name ?? "—")}\n−${pctText(p.discount ?? 0)} · ${rub(paid(p))}` });
    else without.push(p.assortment?.name ?? "—");
  }
  return { photos, without };
}

async function ownerChat(): Promise<number | null> {
  const { data, error } = await supabaseAdmin.from("coach_users").select("telegram_chat_id").eq("is_protected", true).eq("status", "approved").maybeSingle();
  if (error) throw error;
  return data ? Number(data.telegram_chat_id) : null;
}

// Торговые дни для проверки: сегодня по Алматы; до 03:00 ещё и вчерашний (после полуночи магазин ещё закрывается).
function datesToScan(): string[] {
  const now = new Date(Date.now() + 5 * 3600 * 1000);
  const today = now.toISOString().slice(0, 10);
  if (now.getUTCHours() >= 3) return [today];
  return [new Date(now.getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10), today];
}

export async function sendDiscountAlerts(opts: { dry?: boolean; date?: string } = {}): Promise<{ checks: { number: string; positions: number; photos: number; text?: string }[]; sent: number; errors: string[] }> {
  const chat = opts.dry ? null : await ownerChat();
  const result = { checks: [] as { number: string; positions: number; photos: number; text?: string }[], sent: 0, errors: [] as string[] };
  for (const date of opts.date ? [opts.date] : datesToScan()) {
    for (const c of await findDiscountChecks(date)) {
      const number = c.demand.name ?? "—";
      try {
        const text = await buildDiscountMessage(c);
        const { photos, without } = await discountPhotos(c);
        const full = without.length > 0 && photos.length > 0 ? `${text}\n\n<i>Без фото в МойСклад: ${escapeHtml(without.join("; "))}</i>` : text;
        result.checks.push({ number, positions: c.big.length, photos: photos.length, text: opts.dry ? full : undefined });
        if (opts.dry) continue;
        if (!chat) throw new Error("владелец не подключён к боту-помощнику");
        // отметка до отправки: параллельный запуск не пришлёт то же второй раз; при сбое отметка снимается
        const marks = c.big.filter((p) => p.id).map((p) => ({ position_id: p.id as string, demand_id: c.demand.id ?? "", demand_name: number, discount: p.discount ?? 0 }));
        const claimed = await supabaseAdmin.from("discount_alerts").upsert(marks, { onConflict: "position_id", ignoreDuplicates: true }).select("position_id");
        if (claimed.error) throw new Error(claimed.error.message);
        if ((claimed.data ?? []).length === 0) continue;
        try {
          await telegramTransport.send(chat, full);
          if (photos.length > 0) await sendCoachPhotos(chat, photos);
          result.sent += 1;
        } catch (e) {
          await supabaseAdmin.from("discount_alerts").delete().in("position_id", marks.map((m) => m.position_id));
          throw e;
        }
      } catch (e) {
        result.errors.push(`чек ${number}: ${getErrorMessage(e)}`);
      }
    }
  }
  return result;
}
