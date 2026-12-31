"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { authFetch } from "@/lib/apiClient";
import { useAuth } from "@/components/AuthGate";
import { useStoreSelection } from "@/components/StoreSelection";
import { Card, Chip, Empty, ErrorBox, Field, Modal, PageTitle, btnGhost, btnPrimary, inputCls, selectCls, tdCls, thCls } from "@/components/finance/ui";
import type { PortalCert, PortalEvent, PortalStatus } from "@/lib/certificates/portal";

type Filter = "all" | PortalStatus;

const STATUS_LABEL: Record<PortalStatus, string> = {
  active: "Не использован",
  expired: "Просрочен",
  pending_use: "Ждёт решения",
  used: "Использован",
  returned: "Возвращён",
};
const STATUS_TONE: Record<PortalStatus, "ok" | "warn" | "bad" | "muted"> = {
  active: "ok",
  expired: "bad",
  pending_use: "warn",
  used: "muted",
  returned: "muted",
};
const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "Все" },
  { key: "active", label: "Не использованные" },
  { key: "used", label: "Использованные" },
  { key: "returned", label: "Возвращённые" },
  { key: "expired", label: "Просроченные" },
  { key: "pending_use", label: "Ждут решения" },
];
const EVENT_LABEL: Record<string, string> = {
  sold: "Продан",
  used: "Использован",
  returned: "Возврат оформлен",
  use_requested: "Запрос руководителю: использовать с несовпадающей оплатой",
  use_rejected: "Руководитель отказал",
  use_cancelled: "Запрос отменён",
  seller_changed: "Продавец изменён",
  demand_return: "По чеку был возврат в МойСклад",
  return_flag_kept: "Оставлен использованным (после возврата по чеку)",
  return_flag_restored: "Возвращён в неиспользованные (после возврата по чеку)",
};
const CITY_NAME: Record<string, string> = { point_1: "Актау", point_3: "Актобе" };

const money = (n: number | null | undefined) => (n === null || n === undefined ? "—" : `${Math.round(n).toLocaleString("ru-RU")} ₸`);
const fmtDay = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("ru-RU", { timeZone: "Asia/Almaty", day: "2-digit", month: "2-digit", year: "numeric" }) : "—");
const fmtDateTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("ru-RU", { timeZone: "Asia/Almaty", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

export default function CertificatesPage() {
  const { stores } = useAuth();
  const { selected, isAll } = useStoreSelection();
  const [items, setItems] = useState<PortalCert[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [opened, setOpened] = useState<PortalCert | null>(null);
  const [changing, setChanging] = useState<PortalCert | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = (await authFetch("/api/certificates")) as { certificates: PortalCert[]; canEdit: boolean };
      setItems(r.certificates);
      setCanEdit(r.canEdit);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось загрузить сертификаты");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const cityName = (code: string) => stores.find((s) => s.code === code)?.name ?? CITY_NAME[code] ?? code;

  const scoped = useMemo(() => items.filter((c) => isAll || selected.includes(c.store)), [items, isAll, selected]);
  const counts = useMemo(() => {
    const out: Record<Filter, number> = { all: scoped.length, active: 0, expired: 0, pending_use: 0, used: 0, returned: 0 };
    for (const c of scoped) out[c.status] += 1;
    return out;
  }, [scoped]);
  const sums = useMemo(() => {
    const out: Record<PortalStatus, number> = { active: 0, expired: 0, pending_use: 0, used: 0, returned: 0 };
    for (const c of scoped) out[c.status] += c.amount;
    return out;
  }, [scoped]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const digits = q.replace(/\D/g, "");
    return scoped.filter((c) => {
      if (filter !== "all" && c.status !== filter) return false;
      if (!q) return true;
      return (
        c.number.toLowerCase().includes(q) ||
        c.client.toLowerCase().includes(q) ||
        c.seller.toLowerCase().includes(q) ||
        (digits.length >= 3 && c.phone.replace(/\D/g, "").includes(digits))
      );
    });
  }, [scoped, filter, search]);

  const cityCol = isAll ? scoped.some((c) => c.store !== scoped[0]?.store) : selected.length > 1;

  return (
    <div className="flex flex-col gap-5">
      <PageTitle title="Сертификаты" subtitle="Все подарочные сертификаты: кто продал, кому, на какую сумму, использован ли, срок и возврат. У неиспользованного сертификата можно изменить продавца." />
      <ErrorBox message={error} />
      {notice && <div className="text-[13px] text-accent bg-[#EAF1EA] border border-[#CFE0CF] rounded-md px-3 py-2">{notice}</div>}

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        {(["active", "used", "returned", "expired", "pending_use"] as PortalStatus[]).map((k) => (
          <div key={k} className="bg-surface border border-border rounded-card px-[18px] py-4 flex flex-col gap-1.5">
            <div className="text-xs text-muted">{k === "active" ? "Не использованные" : k === "used" ? "Использованные" : k === "returned" ? "Возвращённые" : k === "expired" ? "Просроченные" : "Ждут решения"}</div>
            <div className="font-serif text-[26px] font-semibold text-ink num">{counts[k]}</div>
            <div className="text-xs text-muted num">{money(sums[k])}</div>
          </div>
        ))}
      </div>

      <Card>
        <div className="flex items-center gap-1 border-b border-border mb-4 flex-wrap">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              className={`text-[13px] px-3.5 py-2.5 -mb-px border-b-2 ${filter === f.key ? "border-accent text-ink font-bold" : "border-transparent text-muted font-medium hover:text-ink"}`}
            >
              {f.label} <span className="text-mutedLight">{counts[f.key]}</span>
            </button>
          ))}
        </div>
        <div className="mb-4 max-w-sm">
          <input className={inputCls} placeholder="Поиск: номер, клиент, телефон, продавец" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>

        {loading ? (
          <Empty>Загрузка…</Empty>
        ) : shown.length === 0 ? (
          <Empty>{scoped.length === 0 ? "Сертификатов пока нет." : "Ничего не найдено."}</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className={thCls}>Номер</th>
                  {cityCol && <th className={thCls}>Город</th>}
                  <th className={thCls}>Номинал</th>
                  <th className={thCls}>Оплата</th>
                  <th className={thCls}>Клиент</th>
                  <th className={thCls}>Продавец</th>
                  <th className={thCls}>Продан</th>
                  <th className={thCls}>Действует до</th>
                  <th className={thCls}>Статус</th>
                  <th className={thCls}></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => (
                  <tr key={c.id}>
                    <td className={`${tdCls} font-semibold`}>{c.number}</td>
                    {cityCol && <td className={tdCls}>{cityName(c.store)}</td>}
                    <td className={`${tdCls} num whitespace-nowrap`}>{money(c.amount)}</td>
                    <td className={tdCls}>{c.pay}</td>
                    <td className={tdCls}>
                      <div>{c.client}</div>
                      <div className="text-[12px] text-muted">{c.phone}</div>
                    </td>
                    <td className={tdCls}>{c.seller}</td>
                    <td className={`${tdCls} whitespace-nowrap`}>{fmtDay(c.soldAt)}</td>
                    <td className={`${tdCls} whitespace-nowrap`}>{fmtDay(c.expiresAt)}</td>
                    <td className={tdCls}>
                      <Chip tone={STATUS_TONE[c.status]}>{STATUS_LABEL[c.status]}</Chip>
                      {c.status === "used" && c.check?.name && <div className="text-[12px] text-muted mt-1">чек {c.check.name}</div>}
                    </td>
                    <td className={`${tdCls} whitespace-nowrap`}>
                      <div className="flex items-center gap-2">
                        <button type="button" className={btnGhost} onClick={() => setOpened(c)}>
                          Подробнее
                        </button>
                        {canEdit && (c.status === "active" || c.status === "expired") && (
                          <button type="button" className={btnGhost} onClick={() => setChanging(c)}>
                            Сменить продавца
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {opened && <DetailsModal cert={opened} cityName={cityName(opened.store)} onClose={() => setOpened(null)} />}
      {changing && (
        <ChangeSellerModal
          cert={changing}
          cityName={cityName(changing.store)}
          onClose={() => setChanging(null)}
          onDone={async (text) => {
            setChanging(null);
            setNotice(text);
            await load();
          }}
        />
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 py-1.5 border-b border-border last:border-b-0 text-[13px]">
      <div className="w-[170px] flex-none text-muted">{label}</div>
      <div className="text-ink min-w-0 break-words">{children}</div>
    </div>
  );
}

function DetailsModal({ cert, cityName, onClose }: { cert: PortalCert; cityName: string; onClose: () => void }) {
  const [events, setEvents] = useState<PortalEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    authFetch(`/api/certificates?events=${cert.id}`)
      .then((r) => {
        if (!cancelled) setEvents((r as { events: PortalEvent[] }).events);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Не удалось загрузить журнал");
      });
    return () => {
      cancelled = true;
    };
  }, [cert.id]);

  return (
    <Modal title={`Сертификат ${cert.number}`} onClose={onClose} wide>
      <div className="flex flex-col gap-4">
        <div>
          <Row label="Статус">
            <Chip tone={STATUS_TONE[cert.status]}>{STATUS_LABEL[cert.status]}</Chip>
          </Row>
          <Row label="Город">{cityName}</Row>
          <Row label="Номинал">{money(cert.amount)}</Row>
          <Row label="Оплата при продаже">{cert.pay}</Row>
          <Row label="Клиент">
            {cert.client}, {cert.phone}
          </Row>
          <Row label="Продавец">{cert.seller}</Row>
          <Row label="Продан">{fmtDateTime(cert.soldAt)}</Row>
          <Row label="Действует до">{fmtDay(cert.expiresAt)}</Row>
          {(cert.status === "used" || cert.status === "pending_use") && cert.check && (
            <>
              <Row label="Чек">
                {cert.check.name ? `№ ${cert.check.name}` : "—"}
                {cert.check.sum !== null ? ` · ${money(cert.check.sum)} (нал ${money(cert.check.cash)}, безнал ${money(cert.check.noncash)})` : ""}
              </Row>
              <Row label="Кассир чека">{cert.check.cashier ?? "—"}</Row>
            </>
          )}
          {cert.status === "used" && <Row label="Использован">{fmtDateTime(cert.usedAt)}</Row>}
          {cert.status === "pending_use" && (
            <>
              <Row label="Запрос подан">{fmtDateTime(cert.requestedAt)}</Row>
              <Row label="Что не совпало">{cert.problem ?? "—"}</Row>
            </>
          )}
          {cert.status === "returned" && (
            <>
              <Row label="Возврат">{fmtDateTime(cert.returnedAt)}</Row>
              <Row label="Оформил">{cert.returnedBy ?? "—"}</Row>
            </>
          )}
          {cert.demandReturn && (
            <Row label="Возврат по чеку">
              {money(cert.demandReturn.sum)} · замечен {fmtDateTime(cert.demandReturn.noticedAt)} ·{" "}
              {cert.demandReturn.decision === "kept" ? "оставлен использованным" : cert.demandReturn.decision === "restored" ? "возвращён в неиспользованные" : "решение не принято"}
            </Row>
          )}
        </div>

        <div>
          <div className="text-[13px] font-bold text-ink mb-2">Журнал</div>
          <ErrorBox message={error} />
          {events === null && !error ? (
            <Empty>Загрузка…</Empty>
          ) : events && events.length === 0 ? (
            <Empty>Записей нет.</Empty>
          ) : (
            <div className="flex flex-col">
              {(events ?? []).map((ev) => (
                <div key={ev.id} className="flex gap-3 py-1.5 border-b border-border last:border-b-0 text-[13px]">
                  <div className="w-[130px] flex-none text-muted">{fmtDateTime(ev.at)}</div>
                  <div className="min-w-0">
                    <div className="text-ink font-medium">{EVENT_LABEL[ev.action] ?? ev.action}</div>
                    <div className="text-muted break-words">
                      {ev.actor}
                      {ev.note ? ` · ${ev.note}` : ""}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="flex justify-end">
          <button type="button" className={btnGhost} onClick={onClose}>
            Закрыть
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ChangeSellerModal({ cert, cityName, onClose, onDone }: { cert: PortalCert; cityName: string; onClose: () => void; onDone: (text: string) => void | Promise<void> }) {
  const [sellers, setSellers] = useState<{ id: string; name: string }[] | null>(null);
  const [sellerId, setSellerId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    authFetch(`/api/certificates?sellers=1&store=${encodeURIComponent(cert.store)}`)
      .then((r) => {
        if (!cancelled) setSellers((r as { sellers: { id: string; name: string }[] }).sellers);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Не удалось загрузить список продавцов");
      });
    return () => {
      cancelled = true;
    };
  }, [cert.store]);

  const options = (sellers ?? []).filter((s) => s.id !== cert.sellerId);

  async function save() {
    if (!sellerId) return;
    setSaving(true);
    setError(null);
    try {
      const r = (await authFetch("/api/certificates", { method: "POST", body: JSON.stringify({ action: "changeSeller", certId: cert.id, sellerId }) })) as { number: string; seller: string };
      await onDone(`Сертификат ${r.number}: продавец изменён на ${r.seller}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось изменить продавца");
      setSaving(false);
    }
  }

  return (
    <Modal title={`Продавец сертификата ${cert.number}`} onClose={onClose}>
      <div className="flex flex-col gap-4">
        <div className="text-[13px] text-muted">
          {cityName} · {money(cert.amount)} · клиент {cert.client}. Сейчас продавец: <span className="text-ink font-semibold">{cert.seller}</span>.
        </div>
        <Field label="Новый продавец" hint="Сотрудники города, которые продавали за последние 60 дней, и подтверждённые консультанты.">
          <select className={selectCls} value={sellerId} onChange={(e) => setSellerId(e.target.value)} disabled={sellers === null}>
            <option value="">{sellers === null && !error ? "Загрузка…" : "Выберите…"}</option>
            {options.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <ErrorBox message={error} />
        <div className="flex justify-end gap-2">
          <button type="button" className={btnGhost} onClick={onClose} disabled={saving}>
            Отмена
          </button>
          <button type="button" className={btnPrimary} onClick={save} disabled={!sellerId || saving}>
            {saving ? "Сохраняю…" : "Сохранить"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
