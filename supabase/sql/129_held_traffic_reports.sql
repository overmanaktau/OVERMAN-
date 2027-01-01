-- Отчёт «до 17:00» и вечерняя конверсия тоже могут ждать: пока счётчик посетителей не передал данные до конца их периода,
-- они не уходят в группы и запоминаются в held_reports (lib/verify/holds.ts).
alter table public.held_reports drop constraint if exists held_reports_kind_check;
alter table public.held_reports add constraint held_reports_kind_check check (kind in ('day', 'week', 'month', 'intraday', 'evening'));
