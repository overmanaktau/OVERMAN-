// Агрегация чеков и возвратов дня по кассам и сотрудникам. Общая для ночной синхронизации
// (app/api/moysklad/sync) и для дневного отчёта «до 16:00» (lib/reports/sales.ts): одни и те же
// правила — возврат вычитается в день возврата, чек аннулируется, когда вернули всё, что в нём было.
import {
  dayWindow,
  fetchDemandInfo,
  fetchReturnedItemsBefore,
  fetchReturnsWithDemand,
  totalCostKopecks,
  type RetailDemand,
  type RetailSalesReturn,
} from "@/lib/moysklad";
import { REGISTER_STORE, SAYA_PARK_REGISTER_ID, SAYA_PARK_RETIRED_FROM } from "@/lib/registers";

export type RegisterAgg = {
  name: string;
  revenue: number;
  receipts: number;
  items: number;
  cost: number;
  returnedAmount: number;
  returnedReceipts: number;
  returnedItems: number;
  // чеки, из которых вернули только часть товаров (в returnedReceipts они не входят)
  partialReturns: number;
};
export type EmployeeAgg = RegisterAgg & { store: string };

export async function aggregateSales(date: string, demands: RetailDemand[], returns: RetailSalesReturn[]) {
  const byRegister = new Map<string, RegisterAgg>();
  // Keyed by `${employeeId}|${store}` — an employee normally sells at one
  // store, but keeping store in the key means a rare cross-store shift
  // shows up as two honest rows instead of getting attributed to whichever
  // store happened to sync last.
  const byEmployee = new Map<string, EmployeeAgg>();
  function emptyAgg(): RegisterAgg {
    return { name: "", revenue: 0, receipts: 0, items: 0, cost: 0, returnedAmount: 0, returnedReceipts: 0, returnedItems: 0, partialReturns: 0 };
  }
  for (const d of demands) {
    const id = d.retailStore?.id;
    const name = d.retailStore?.name;
    if (!id || !name || !REGISTER_STORE[id]) continue; // not a live retail register
    if (id === SAYA_PARK_REGISTER_ID && date >= SAYA_PARK_RETIRED_FROM) continue;
    const agg = byRegister.get(id) ?? { ...emptyAgg(), name };
    agg.revenue += (d.sum ?? 0) / 100;
    agg.receipts += 1;
    agg.items += (d.positions?.rows ?? []).reduce((acc, p) => acc + (p.quantity ?? 0), 0);
    agg.cost += totalCostKopecks(d.positions?.rows) / 100;
    byRegister.set(id, agg);

    const employeeId = d.owner?.id;
    const employeeName = d.owner?.name;
    if (employeeId && employeeName) {
      const store = REGISTER_STORE[id];
      const key = `${employeeId}|${store}`;
      const eAgg = byEmployee.get(key) ?? { ...emptyAgg(), name: employeeName, store };
      eAgg.revenue += (d.sum ?? 0) / 100;
      eAgg.receipts += 1;
      eAgg.items += (d.positions?.rows ?? []).reduce((acc, p) => acc + (p.quantity ?? 0), 0);
      eAgg.cost += totalCostKopecks(d.positions?.rows) / 100;
      byEmployee.set(key, eAgg);
    }
  }

  // A return always subtracts from the day it happened on, not the day of
  // the original sale — today's return reduces today's numbers, period. It
  // also voids the receipt itself (receipts_count -1) when the whole original
  // check came back (a single-item check, or a multi-item check returned in
  // full), since there's no completed sale left; a return of only part of a
  // multi-item check just shrinks that receipt, it doesn't void it.
  // Counts are shown as they are, not clamped at zero: a return of a sale
  // made on an earlier day leaves a negative number for the return day.
  // returnedAmount/returnedReceipts/returnedItems are kept alongside so the
  // UI can show both the final (already-netted) figure and, next to it, how
  // much of it was returns.
  let returnedAmount = 0;
  let voidedReceipts = 0;
  // по ссылке на чек: частично возвращённые и те, что за эти же возвраты вернули целиком
  const partialChecks = new Map<string, { register: string; employee: string | null }>();
  const voidedChecks = new Set<string>();
  for (const r of returns) {
    const id = r.retailStore?.id;
    const name = r.retailStore?.name;
    if (!id || !name || !REGISTER_STORE[id]) continue;
    if (id === SAYA_PARK_REGISTER_ID && date >= SAYA_PARK_RETIRED_FROM) continue;
    const agg = byRegister.get(id) ?? { ...emptyAgg(), name };
    const rSum = (r.sum ?? 0) / 100;
    const rItems = (r.positions?.rows ?? []).reduce((acc, p) => acc + (p.quantity ?? 0), 0);
    agg.revenue -= rSum;
    agg.items -= rItems;
    agg.cost -= totalCostKopecks(r.positions?.rows) / 100;
    agg.returnedAmount += rSum;
    agg.returnedItems += rItems;
    returnedAmount += rSum;

    let voidedThisReturn = false;
    const demandHref = r.demand?.meta?.href;
    if (demandHref) {
      const { items: originalItemCount, moment: demandMoment } = await fetchDemandInfo(demandHref);
      // Чек аннулируется, если вернули всё, что в нём было: чек из одного товара или любой
      // чек, вернувшийся целиком (вернули столько товаров, сколько в нём было). Если чек
      // возвращали по частям — несколькими документами и даже в разные дни, — он аннулируется
      // на том возврате, которым вернули последний товар (считаем всё, что вернули раньше).
      const returnedBefore = await fetchReturnedItemsBefore(demandHref, demandMoment, r);
      if (originalItemCount > 0 && returnedBefore < originalItemCount && returnedBefore + rItems >= originalItemCount) {
        agg.receipts -= 1;
        agg.returnedReceipts += 1;
        voidedReceipts += 1;
        voidedThisReturn = true;
        voidedChecks.add(demandHref);
      } else if (originalItemCount > 0 && returnedBefore + rItems < originalItemCount) {
        partialChecks.set(demandHref, { register: id, employee: r.owner?.id && r.owner?.name ? `${r.owner.id}|${REGISTER_STORE[id]}` : null });
      }
    }
    byRegister.set(id, agg);

    const employeeId = r.owner?.id;
    const employeeName = r.owner?.name;
    if (employeeId && employeeName) {
      const store = REGISTER_STORE[id];
      const key = `${employeeId}|${store}`;
      const eAgg = byEmployee.get(key) ?? { ...emptyAgg(), name: employeeName, store };
      eAgg.revenue -= rSum;
      eAgg.items -= rItems;
      eAgg.cost -= totalCostKopecks(r.positions?.rows) / 100;
      eAgg.returnedAmount += rSum;
      eAgg.returnedItems += rItems;
      if (voidedThisReturn) {
        eAgg.receipts -= 1;
        eAgg.returnedReceipts += 1;
      }
      byEmployee.set(key, eAgg);
    }
  }

  for (const [href, p] of partialChecks) {
    if (voidedChecks.has(href)) continue;
    const register = byRegister.get(p.register);
    if (register) register.partialReturns += 1;
    const employee = p.employee ? byEmployee.get(p.employee) : undefined;
    if (employee) employee.partialReturns += 1;
  }

  return { byRegister, byEmployee, returnedAmount, voidedReceipts };
}

// То же «N част.» за несколько дней: по одной записи на каждый частично возвращённый чек — его касса и
// кто оформлял последний возврат. Правило то же, что в aggregateSales: чек частичный, если по конец
// периода вернули меньше товаров, чем в нём было.
export async function partialReturnsForRange(fromDate: string, toDate: string): Promise<{ registerId: string; employeeId: string }[]> {
  const idOf = (ref?: { meta?: { href?: string } } | null) => ref?.meta?.href?.split("/").pop()?.split("?")[0] ?? "";
  const qty = (positions?: { rows?: { quantity?: number }[] }) => (positions?.rows ?? []).reduce((acc, p) => acc + (p.quantity ?? 0), 0);
  const start = dayWindow(fromDate).from;
  const checks = new Map<string, { sold: number; soldAt: string; returned: number; registerId: string; employeeId: string }>();
  for (const r of await fetchReturnsWithDemand(start, dayWindow(toDate).to)) {
    const href = r.demand?.meta?.href;
    if (!href) continue;
    const check = checks.get(href) ?? { sold: qty(r.demand?.positions), soldAt: r.demand?.moment ?? "", returned: 0, registerId: "", employeeId: "" };
    check.returned += qty(r.positions);
    check.registerId = idOf(r.retailStore);
    check.employeeId = idOf(r.owner);
    checks.set(href, check);
  }
  // чеки, проданные до начала периода, могли частично вернуть ещё раньше — добавляем те возвраты
  const oldest = [...checks.values()].map((c) => c.soldAt).filter((m) => m && m < start).sort()[0];
  if (oldest) {
    for (const r of await fetchReturnsWithDemand(oldest, start)) {
      const check = checks.get(r.demand?.meta?.href ?? "");
      if (check) check.returned += qty(r.positions);
    }
  }
  return [...checks.values()].filter((c) => c.returned < c.sold);
}
