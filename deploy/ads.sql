-- CosmoLauncher: рекламные места (King of the Hill), заказы и заявки серверов.
-- Выполнить в Supabase → SQL Editor. Повторный запуск безопасен.

-- ================= Обложки и скриншоты сборок =================
alter table public.packs add column if not exists tags text[] not null default '{}';
alter table public.packs add column if not exists cover_path text;
alter table public.packs add column if not exists screenshots text[] not null default '{}';
create index if not exists packs_tags on public.packs using gin (tags);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('pack-media', 'pack-media', true, 3145728, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;
drop policy if exists "pack media upload own" on storage.objects;
create policy "pack media upload own" on storage.objects for insert to authenticated
  with check (bucket_id = 'pack-media' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "pack media update own" on storage.objects;
create policy "pack media update own" on storage.objects for update to authenticated
  using (bucket_id = 'pack-media' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "pack media delete own" on storage.objects;
create policy "pack media delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'pack-media' and (storage.foldername(name))[1] = auth.uid()::text);

-- Баннеры серверов (загружает бот сервисным ключом)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('ad-media', 'ad-media', true, 5242880, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;

-- ================= Рекламные места =================
-- kind: list — топ списка серверов (места 1..positions), banner — баннер на главной
create table if not exists public.ad_slots (
  id text primary key check (id ~ '^[a-z0-9]{2,16}$'),
  title text not null,
  description text not null default '',
  kind text not null check (kind in ('list', 'banner')),
  positions int not null check (positions between 1 and 50),
  base_price_rub int not null check (base_price_rub > 0),   -- цена 1-го места, когда оно свободно
  position_discount_pct int not null default 15 check (position_discount_pct between 0 and 90), -- каждое место ниже дешевле на %
  step_rub int not null default 1000 check (step_rub >= 0), -- насколько дороже прошлой ставки, чтобы перебить
  duration_days int not null default 30 check (duration_days between 1 and 365),
  active boolean not null default true,
  sort int not null default 0
);
alter table public.ad_slots enable row level security;
drop policy if exists "ad slots readable" on public.ad_slots;
create policy "ad slots readable" on public.ad_slots for select using (active);

insert into public.ad_slots (id, title, description, kind, positions, base_price_rub, position_discount_pct, step_rub, duration_days, sort) values
  ('top', 'Топ списка серверов', 'Твой сервер в начале вкладки «Серверы» в лаунчере и в списке серверов в игре. Места 1–3 с плашкой ТОП.', 'list', 10, 20000, 12, 2000, 30, 1),
  ('banner', 'Баннер на главной', 'Большой баннер с кнопкой «Играть» на главном экране лаунчера — его видит каждый игрок при запуске.', 'banner', 3, 30000, 25, 3000, 30, 2)
on conflict (id) do nothing;

-- ================= Заявки серверов =================
create table if not exists public.server_submissions (
  id uuid primary key default gen_random_uuid(),
  order_id uuid,
  user_id uuid references auth.users on delete set null,
  tg_user_id bigint,
  tg_username text,
  name text not null default '' check (char_length(name) <= 40),
  ip text not null default '' check (char_length(ip) <= 80),
  version text not null default '' check (char_length(version) <= 30),
  description text not null default '' check (char_length(description) <= 300),
  banner_path text,
  auth_type text not null default 'offline' check (auth_type in ('offline', 'license', 'both')),
  modes text[] not null default '{}',
  url text check (url is null or url ~ '^https?://'),
  status text not null default 'draft' check (status in ('draft', 'pending_moderation', 'approved', 'rejected')),
  reject_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.server_submissions enable row level security;
-- Пользователь сайта видит свои заявки; писать может только бот (сервисный ключ)
drop policy if exists "submissions own" on public.server_submissions;
create policy "submissions own" on public.server_submissions for select to authenticated using (user_id = auth.uid());

-- ================= Заказы =================
create table if not exists public.ad_orders (
  id uuid primary key default gen_random_uuid(),
  token text not null unique default replace(gen_random_uuid()::text, '-', ''),
  slot_id text not null references public.ad_slots(id),
  position int not null check (position >= 1),
  amount_rub int not null check (amount_rub > 0),
  method text not null check (method in ('crypto', 'card')),
  status text not null default 'created' check (status in ('created', 'paid', 'submitted', 'published', 'rejected', 'cancelled', 'expired')),
  user_id uuid references auth.users on delete set null,
  tg_user_id bigint,
  provider text,
  provider_invoice_id text,
  pay_url text,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ad_orders_user on public.ad_orders (user_id, created_at desc);
alter table public.ad_orders enable row level security;
drop policy if exists "orders own" on public.ad_orders;
create policy "orders own" on public.ad_orders for select to authenticated using (user_id = auth.uid());

-- ================= Занятые места =================
create table if not exists public.ad_placements (
  id uuid primary key default gen_random_uuid(),
  slot_id text not null references public.ad_slots(id),
  position int not null check (position >= 1),
  submission_id uuid not null references public.server_submissions(id) on delete cascade,
  order_id uuid references public.ad_orders(id) on delete set null,
  price_paid_rub int not null,
  starts_at timestamptz not null default now(),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists ad_placements_slot on public.ad_placements (slot_id, position);
alter table public.ad_placements enable row level security;
-- Читается только через ad_board() и публичные представления

-- ---------- Цена места ----------
-- Свободное место N: base * (1 - discount)^(N-1), округлено до 100 ₽.
-- Занятое место N: max(цена свободного, ставка текущего владельца + шаг).
create or replace function public.ad_price(p_slot text, p_position int) returns int
language sql stable security definer set search_path = public as $$
  with s as (select * from public.ad_slots where id = p_slot),
  free as (
    select (round(s.base_price_rub * power(1 - s.position_discount_pct / 100.0, p_position - 1) / 100.0) * 100)::int as price, s.step_rub
    from s
  ),
  occ as (
    select p.price_paid_rub from (
      select price_paid_rub, row_number() over (order by position, created_at) as rn
      from public.ad_placements where slot_id = p_slot and expires_at > now()
    ) p where p.rn = p_position
  )
  select greatest(free.price, coalesce((select price_paid_rub from occ) + free.step_rub, 0)) from free;
$$;

-- ---------- Доска объявлений для сайта: все места, кто занимает, цена ----------
create or replace function public.ad_board() returns table (
  slot_id text, slot_title text, slot_description text, kind text, duration_days int,
  "position" int, occupied boolean, server_name text, server_ip text, expires_at timestamptz, price_rub int
)
language sql stable security definer set search_path = public as $$
  with active as (
    select p.*, row_number() over (partition by p.slot_id order by p.position, p.created_at) as rn
    from public.ad_placements p where p.expires_at > now()
  )
  select s.id, s.title, s.description, s.kind, s.duration_days,
         g.n, a.id is not null, sub.name, sub.ip, a.expires_at,
         public.ad_price(s.id, g.n)
  from public.ad_slots s
  cross join lateral generate_series(1, s.positions) as g(n)
  left join active a on a.slot_id = s.id and a.rn = g.n
  left join public.server_submissions sub on sub.id = a.submission_id
  where s.active
  order by s.sort, g.n;
$$;
grant execute on function public.ad_board() to anon, authenticated;
grant execute on function public.ad_price(text, int) to anon, authenticated;

-- ---------- Публикация: сдвиг King of the Hill ----------
-- Новый сервер встаёт на место N, все с N и ниже сдвигаются на +1, выпавшие за последнее место снимаются.
-- Вызывает только бот (service_role) после одобрения модератором.
create or replace function public.ad_publish(p_submission uuid) returns int
language plpgsql security definer set search_path = public as $$
declare
  o public.ad_orders;
  s public.ad_slots;
  sub public.server_submissions;
  target int;
begin
  select * into sub from public.server_submissions where id = p_submission for update;
  if sub.id is null then raise exception 'Заявка не найдена'; end if;
  select * into o from public.ad_orders where id = sub.order_id for update;
  if o.id is null then raise exception 'У заявки нет заказа'; end if;
  if o.status not in ('paid', 'submitted') then raise exception 'Заказ не оплачен (статус %)', o.status; end if;
  select * into s from public.ad_slots where id = o.slot_id;
  perform pg_advisory_xact_lock(hashtext('ad_slot:' || s.id));

  -- 1) Убираем истёкшие и перенумеровываем активные подряд: 1, 2, 3…
  delete from public.ad_placements where slot_id = s.id and expires_at <= now();
  with r as (
    select id, row_number() over (order by position, created_at) as rn from public.ad_placements where slot_id = s.id
  )
  update public.ad_placements p set position = r.rn from r where p.id = r.id;

  -- 2) Место не ниже первого свободного (нельзя купить 7-е, если занято только 2)
  target := least(o.position, (select count(*) + 1 from public.ad_placements where slot_id = s.id));

  -- 3) Сдвиг вниз всех с этого места и ниже
  update public.ad_placements set position = position + 1 where slot_id = s.id and position >= target;

  -- 4) Новый — на своё место
  insert into public.ad_placements (slot_id, position, submission_id, order_id, price_paid_rub, expires_at)
  values (s.id, target, sub.id, o.id, o.amount_rub, now() + make_interval(days => s.duration_days));

  -- 5) Кто выпал за пределы слота — снимается
  delete from public.ad_placements where slot_id = s.id and position > s.positions;

  update public.server_submissions set status = 'approved', reject_reason = null, updated_at = now() where id = sub.id;
  update public.ad_orders set status = 'published', updated_at = now() where id = o.id;
  return target;
end; $$;
revoke execute on function public.ad_publish(uuid) from public, anon, authenticated;

-- ---------- Что видит лаунчер ----------
create or replace view public.public_servers as
  with active as (
    select p.*, row_number() over (order by p.position, p.created_at) as rn
    from public.ad_placements p where p.slot_id = 'top' and p.expires_at > now()
  )
  select a.rn::int as position, sub.id, sub.name, sub.ip, sub.version, sub.description,
         case when sub.banner_path is not null then 'https://ytivtplcdsgwmzuxykhk.supabase.co/storage/v1/object/public/ad-media/' || sub.banner_path end as banner,
         sub.auth_type, sub.modes, sub.url, a.expires_at
  from active a join public.server_submissions sub on sub.id = a.submission_id
  order by a.rn;

create or replace view public.public_banners as
  with active as (
    select p.*, row_number() over (order by p.position, p.created_at) as rn
    from public.ad_placements p where p.slot_id = 'banner' and p.expires_at > now()
  )
  select a.rn::int as position, sub.id, sub.name, sub.ip, sub.description,
         case when sub.banner_path is not null then 'https://ytivtplcdsgwmzuxykhk.supabase.co/storage/v1/object/public/ad-media/' || sub.banner_path end as banner,
         sub.url
  from active a join public.server_submissions sub on sub.id = a.submission_id
  order by a.rn;

grant select on public.public_servers to anon, authenticated;
grant select on public.public_banners to anon, authenticated;
