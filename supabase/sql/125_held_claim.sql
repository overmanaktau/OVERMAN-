-- Чтобы один задержанный отчёт не ушёл дважды, когда сверка запускается одновременно (расписание и кнопка в боте): перед отправкой запуск
-- «занимает» строку (claimed_at), второй её пропускает. Если отправка оборвалась, через 10 минут строка снова свободна.
alter table public.held_reports add column if not exists claimed_at timestamptz;
alter table public.held_pdfs add column if not exists claimed_at timestamptz;
