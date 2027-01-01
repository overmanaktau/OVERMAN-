-- Удержание только из-за трафика не касается отчётов, где трафика нет (PDF «Склад — обзор»): lib/verify/holds.ts.
alter table public.report_holds add column if not exists traffic_only boolean not null default false;
