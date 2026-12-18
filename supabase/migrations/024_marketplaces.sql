-- 024: platform orders (iFood, 99Food) in the order board.

-- Orders: channel and platform data
alter table public.orders
  add column channel text not null default 'propria',
  add column external_id text,
  add column external_display_id text,
  add column external_logistics boolean,
  add column scheduled_for timestamptz,
  add column external_payload jsonb,
  add column external_store_id text,
  add column auto_accepted boolean not null default false,
  add column sync_error text,
  add column cancel_request jsonb;

alter table public.orders alter column guest_session_id drop not null;

alter table public.orders
  add constraint orders_channel_check check (channel in ('propria','ifood','99food')),
  add constraint orders_channel_external check ((channel = 'propria') = (external_id is null)),
  add constraint orders_channel_guest check (channel <> 'propria' or guest_session_id is not null);

create unique index orders_channel_external_uq on public.orders(channel, external_id) where external_id is not null;

-- Payment: 'online' (paid on the platform); own-order rules stay as they were
alter table public.orders drop constraint orders_payment_method_check;
alter table public.orders add constraint orders_payment_method_check
  check (payment_method in ('dinheiro','cartao','pix','online'));

alter table public.orders drop constraint orders_fulfillment_payment;
alter table public.orders add constraint orders_fulfillment_payment check (
  case when channel = 'propria' then (fulfillment = 'mesa') = (payment_method is null)
       else payment_method is not null end);

alter table public.orders drop constraint orders_change;
alter table public.orders add constraint orders_change check (
  channel <> 'propria' or change_for_cents is null or (payment_method = 'dinheiro' and change_for_cents >= total_cents));

-- Items and addresses of platform orders
alter table public.order_items
  alter column product_id drop not null,
  add column external_code text,
  add column details text check (length(details) <= 1000);

create function public.order_items_require_product() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.product_id is null
     and exists (select 1 from orders o where o.id = new.order_id and o.channel = 'propria') then
    raise exception 'INVALID_INPUT';
  end if;
  return new;
end $$;
create trigger order_items_require_product before insert on public.order_items
  for each row execute function public.order_items_require_product();
revoke all on function public.order_items_require_product() from public, anon, authenticated;

alter table public.order_addresses alter column zone_id drop not null;

alter table public.order_status_events
  add column actor_kind text not null default 'equipe' check (actor_kind in ('equipe','entregador','plataforma'));

alter table public.restaurants
  add column food99_fee_percent numeric(5,2) check (food99_fee_percent between 0 and 60);

-- Marketplace tables
create table public.marketplace_links (
 id uuid primary key default gen_random_uuid(),
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 channel text not null check (channel in ('ifood','99food')),
 external_store_id text not null check (length(trim(external_store_id)) > 0),
 status text not null default 'ativo' check (status in ('ativo','erro','desvinculado')),
 linked_at timestamptz not null default now(),
 last_event_at timestamptz,
 last_error text,
 last_reconciled_at timestamptz,
 reconciling_until timestamptz,
 unique (channel, external_store_id),
 unique (restaurant_id, channel)
);

create table public.marketplace_events (
 id uuid primary key default gen_random_uuid(),
 channel text not null check (channel in ('ifood','99food')),
 external_event_id text not null,
 external_store_id text,
 restaurant_id uuid references public.restaurants(id) on delete cascade,
 kind text not null,
 payload jsonb not null default '{}'::jsonb,
 received_at timestamptz not null default now(),
 processed_at timestamptz,
 error text,
 unique (channel, external_event_id)
);
create index marketplace_events_received on public.marketplace_events(received_at);
create index marketplace_events_restaurant on public.marketplace_events(restaurant_id) where processed_at is null;

create table public.marketplace_outbox (
 id uuid primary key default gen_random_uuid(),
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 order_id uuid not null,
 channel text not null check (channel in ('ifood','99food')),
 action text not null,
 payload jsonb not null default '{}'::jsonb,
 attempts integer not null default 0,
 next_attempt_at timestamptz not null default now(),
 last_error text,
 done_at timestamptz,
 created_at timestamptz not null default now(),
 foreign key (restaurant_id, order_id) references public.orders(restaurant_id, id) on delete cascade
);
create index marketplace_outbox_due on public.marketplace_outbox(next_attempt_at) where done_at is null;

do $$ declare t text; begin
 foreach t in array array['marketplace_links','marketplace_events','marketplace_outbox'] loop
  execute format('alter table public.%I enable row level security', t);
  execute format('revoke all on public.%I from public, anon, authenticated', t);
 end loop;
end $$;
