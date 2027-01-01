// Счётчики посетителей GSM Counters (http://www.gsmcounters.com, публичный
// Web API, описание — на главной странице сервиса). Ключ организации лежит в
// переменной окружения GSMCOUNTERS_ORG_KEY, на клиент не попадает.
const BASE_URL = "http://www.gsmcounters.com/api";

// Какой счётчик к какой точке относится — по названию объекта в портале
// счётчиков (ObjectCode): так не нужно вшивать ключи устройств в код.
const STORE_BY_OBJECT_CODE: Record<string, string> = {
  Overman: "point_1", // Актау
  "Overman Aktobe": "point_3", // Актобе
};

// Рабочее время магазина — с 10:00 до полуночи (часы с 10 по 23, час «23:00» это 23:00–23:59), одинаково для обеих точек (решение владельца
// 27.10.2026). Окно задаём сами и берём данные счётчика целиком, без фильтра рабочего времени GSM (useTimeTableFilter=false): GSM
// отбрасывает последний час даже при расписании до 23:59, а так расписание в кабинете GSM (хоть 00:00–00:00, хоть другое) на портал не влияет.
const WORK_FROM_HOUR = 10;
const WORK_TO_HOUR = 24; // не включая: час «23:00» входит
const TIMETABLE_FILTER = "false";

// Сколько процентов «вошло» вычитается по точке. Актау: счётчик у входа
// считает и тех, кто зашёл не за покупкой (сотрудники и т.п.), — по решению
// владельца в трафик идёт «вошло» минус 5%, с 14.11.2026 — минус 10%. Актобе — минус 3% (с 11.11.2026). Уже внесённое не пересчитываем, новый процент действует со следующей загрузки.
const DEDUCT_PERCENT: Record<string, number> = { point_1: 10, point_3: 3 };

function orgKey(): string {
  const key = process.env.GSMCOUNTERS_ORG_KEY;
  if (!key) throw new Error("GSMCOUNTERS_ORG_KEY не задан.");
  return key;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, { headers: { Accept: "application/json" }, cache: "no-store" });
  if (!res.ok) throw new Error(`GSM Counters ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return res.json() as Promise<T>;
}

type DeviceInfo = { Key: string; ObjectCode: string; DtDataTo: string };
type DeviceData = { Key: string; Items: { DTime: string; Income: number; Outcome: number }[] };

export type DailyTraffic = {
  store: string;
  date: string; // YYYY-MM-DD
  income: number; // «вошло» за сутки по счётчику (сумма почасовых значений)
  fact: number; // сколько идёт в трафик факт: income минус процент точки
  complete: boolean; // счётчик уже передал данные до конца этих суток
};

// Сколько последних суток запросить у счётчиков, чтобы в них попал день `dateYmd` (сервис отдаёт не больше 20).
function daysBack(dateYmd: string): number {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Almaty" }).format(new Date());
  const diff = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dateYmd}T00:00:00Z`)) / 86400000);
  return Math.min(Math.max(diff + 1, 2), 20);
}

// Трафик точек за один день по часам с `fromHour` (по умолчанию 10:00) до `untilHour`:00 (не включая, но не позже конца рабочего дня) — для дневного отчёта
// «сегодня до 17:00» и вечернего. Возвращает карту точка → { income, fact }, fact — с вычетом процента точки.
export async function fetchTrafficUntilHour(
  dateYmd: string,
  untilHour: number,
  fromHour = WORK_FROM_HOUR
): Promise<Map<string, { income: number; fact: number }>> {
  const key = orgKey();
  const [devices, data] = await Promise.all([
    getJson<DeviceInfo[]>(`/device/list/${key}`),
    getJson<DeviceData[]>(`/data/${key}/${daysBack(dateYmd)}/${TIMETABLE_FILTER}`),
  ]);
  const deviceByKey = new Map(devices.map((d) => [d.Key, d]));
  const incomeByStore = new Map<string, number>();
  for (const device of data) {
    const info = deviceByKey.get(device.Key);
    const store = info ? STORE_BY_OBJECT_CODE[info.ObjectCode] : undefined;
    if (!info || !store) continue;
    for (const item of device.Items) {
      if (item.DTime.slice(0, 10) !== dateYmd) continue;
      const hour = Number(item.DTime.slice(11, 13));
      if (hour < fromHour || hour >= Math.min(untilHour, WORK_TO_HOUR)) continue;
      incomeByStore.set(store, (incomeByStore.get(store) ?? 0) + (Number(item.Income) || 0));
    }
  }
  const result = new Map<string, { income: number; fact: number }>();
  for (const [store, income] of incomeByStore) {
    const percent = DEDUCT_PERCENT[store] ?? 0;
    result.set(store, { income, fact: Math.round(income * (1 - percent / 100) * 100) / 100 });
  }
  return result;
}

// До какого момента счётчик каждой точки уже передал данные: точка → «2026-12-31T22:59:00». Счётчики передают раз в час.
export async function fetchTrafficDataTo(): Promise<Map<string, string>> {
  const devices = await getJson<DeviceInfo[]>(`/device/list/${orgKey()}`);
  const result = new Map<string, string>();
  for (const device of devices) {
    const store = STORE_BY_OBJECT_CODE[device.ObjectCode];
    if (store) result.set(store, device.DtDataTo);
  }
  return result;
}

// «Вошло» (Income) по суткам для каждой точки за последние `days` дней
// (максимум 20 — ограничение метода сервиса). Текущие незавершённые сутки в
// ответ не включаются. Суммируются часы рабочего времени 10:00–23:59 (WORK_FROM_HOUR … WORK_TO_HOUR).
export async function fetchDailyTraffic(days: number, todayYmd: string, fromYmd?: string): Promise<DailyTraffic[]> {
  const key = orgKey();
  const [devices, data] = await Promise.all([
    getJson<DeviceInfo[]>(`/device/list/${key}`),
    getJson<DeviceData[]>(`/data/${key}/${Math.min(Math.max(days, 1), 20)}/${TIMETABLE_FILTER}`),
  ]);
  const deviceByKey = new Map(devices.map((d) => [d.Key, d]));
  const result: DailyTraffic[] = [];
  for (const device of data) {
    const info = deviceByKey.get(device.Key);
    const store = info ? STORE_BY_OBJECT_CODE[info.ObjectCode] : undefined;
    if (!info || !store) continue;
    const byDate = new Map<string, number>();
    for (const item of device.Items) {
      const hour = Number(item.DTime.slice(11, 13));
      if (hour < WORK_FROM_HOUR || hour >= WORK_TO_HOUR) continue;
      const date = item.DTime.slice(0, 10);
      byDate.set(date, (byDate.get(date) ?? 0) + (Number(item.Income) || 0));
    }
    for (const [date, income] of byDate) {
      if (date >= todayYmd) continue; // сегодня ещё идёт
      if (fromYmd && date < fromYmd) continue; // более ранние дни не трогаем
      const percent = DEDUCT_PERCENT[store] ?? 0;
      const fact = Math.round(income * (1 - percent / 100) * 100) / 100;
      // Данные суток полные, если счётчик передал данные до конца этих суток (23:59) — последний рабочий час уже в сумме.
      const complete = info.DtDataTo >= `${date}T23:59:00`;
      result.push({ store, date, income, fact, complete });
    }
  }
  return result.sort((a, b) => (a.date === b.date ? a.store.localeCompare(b.store) : a.date.localeCompare(b.date)));
}
