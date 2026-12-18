-- Уведомления владельцу о продажах со скидкой 20% и больше (Актау): по одной записи на позицию чека, чтобы не слать дважды.
create table if not exists public.discount_alerts (
  position_id text primary key,
  demand_id text not null,
  demand_name text,
  discount numeric not null,
  sent_at timestamptz not null default now()
);
alter table public.discount_alerts enable row level security;
