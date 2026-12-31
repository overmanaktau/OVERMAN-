// Раздел «Сертификаты» на сайте портала: полный список сертификатов (продажа, срок, использование, возврат, журнал)
// и смена продавца у неиспользованного сертификата. Данные те же, что ведёт бот-помощник и экран кассы (таблицы certificates и certificate_events).
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { citySellers, isExpired, logEvent, payText, type Cert } from "@/lib/coach/certificates";

// Состояние для списка: «просрочен» — неиспользованный сертификат, у которого вышел срок.
export type PortalStatus = "active" | "expired" | "pending_use" | "used" | "returned";

export type PortalCert = {
  id: number;
  store: string;
  number: string;
  amount: number;
  payCash: number;
  payNoncash: number;
  pay: string;
  client: string;
  phone: string;
  seller: string;
  sellerId: string;
  soldAt: string;
  expiresAt: string;
  status: PortalStatus;
  usedAt: string | null;
  check: { name: string | null; sum: number | null; cash: number | null; noncash: number | null; cashier: string | null; moment: string | null } | null;
  requestedAt: string | null;
  problem: string | null;
  returnedAt: string | null;
  returnedBy: string | null;
  demandReturn: { sum: number; noticedAt: string | null; decision: "kept" | "restored" | null } | null;
};

function statusOf(c: Cert): PortalStatus {
  if (c.status === "active") return isExpired(c) ? "expired" : "active";
  return c.status;
}

function toPortal(c: Cert): PortalCert {
  const hasCheck = c.status === "used" || c.status === "pending_use";
  return {
    id: c.id,
    store: c.store,
    number: c.number,
    amount: c.amount,
    payCash: c.pay_cash,
    payNoncash: c.pay_noncash,
    pay: payText(c),
    client: c.client_name,
    phone: c.client_phone,
    seller: c.seller_name,
    sellerId: c.seller_ms_id,
    soldAt: c.sold_at,
    expiresAt: c.expires_at,
    status: statusOf(c),
    usedAt: c.used_at,
    check: hasCheck
      ? { name: c.use_demand_name, sum: c.use_demand_sum, cash: c.use_demand_cash, noncash: c.use_demand_noncash, cashier: c.use_demand_cashier, moment: c.use_demand_moment }
      : null,
    requestedAt: c.status === "pending_use" ? c.use_requested_at : null,
    problem: c.status === "pending_use" ? c.use_problem : null,
    returnedAt: c.returned_at,
    returnedBy: c.returned_by,
    demandReturn: c.demand_return_noticed_at ? { sum: c.demand_return_sum, noticedAt: c.demand_return_noticed_at, decision: c.demand_return_decision } : null,
  };
}

// Все сертификаты городов, к которым у пользователя есть доступ (новые продажи сверху).
export async function listCertificates(stores: string[]): Promise<PortalCert[]> {
  if (stores.length === 0) return [];
  const rows: Cert[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .select("*")
      .in("store", stores)
      .order("sold_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + 999);
    if (error) throw error;
    rows.push(...((data ?? []) as Cert[]));
    if (!data || data.length < 1000) break;
  }
  return rows.map(toPortal);
}

export type PortalEvent = { id: number; at: string; actor: string; action: string; note: string | null };

// Журнал одного сертификата (кто и что с ним сделал), только если сертификат в доступном городе.
export async function certificateEvents(stores: string[], certId: number): Promise<PortalEvent[] | null> {
  const { data: cert, error: certError } = await supabaseAdmin.from("certificates").select("id, store").eq("id", certId).maybeSingle();
  if (certError) throw certError;
  if (!cert || !stores.includes(cert.store as string)) return null;
  const { data, error } = await supabaseAdmin.from("certificate_events").select("id, at, actor, action, note").eq("certificate_id", certId).order("at", { ascending: true }).order("id", { ascending: true });
  if (error) throw error;
  return (data ?? []) as PortalEvent[];
}

// Кого можно назначить продавцом сертификата в городе: сотрудники МойСклад города (как при продаже в боте и на кассе).
export async function sellerChoices(store: string) {
  return citySellers(store);
}

// Смена продавца — только у неиспользованного сертификата (статус «не использован» или «просрочен»): использованный, возвращённый
// и ждущий решения руководителя уже не меняются. Запись остаётся в журнале сертификата.
export async function changeSeller(stores: string[], certId: number, sellerId: string, actor: string): Promise<{ ok: true; number: string; seller: string } | { error: string }> {
  const { data: current, error: readError } = await supabaseAdmin.from("certificates").select("id, store, number, status, seller_ms_id, seller_name").eq("id", certId).maybeSingle();
  if (readError) throw readError;
  if (!current || !stores.includes(current.store as string)) return { error: "Сертификат не найден." };
  if (current.status !== "active") return { error: "Продавца можно менять только у неиспользованного сертификата." };
  const seller = (await sellerChoices(current.store as string)).find((s) => s.id === sellerId);
  if (!seller) return { error: "Этого сотрудника нет в списке продавцов города." };
  if (seller.id === current.seller_ms_id) return { error: "Этот сотрудник уже указан продавцом." };
  const { data, error } = await supabaseAdmin
    .from("certificates")
    .update({ seller_ms_id: seller.id, seller_name: seller.name })
    .eq("id", certId)
    .eq("status", "active")
    .select("id");
  if (error) throw error;
  if (!data || data.length === 0) return { error: "Сертификат уже изменился (использован, возвращён или ждёт решения). Обновите страницу." };
  await logEvent(certId, actor, "seller_changed", `${current.seller_name} → ${seller.name} (с сайта)`);
  return { ok: true, number: current.number as string, seller: seller.name };
}
