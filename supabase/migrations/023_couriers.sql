-- 023: couriers (entregadores), delivery runs and shared order transitions.

-- Restaurant settings
alter table public.restaurants
  add column courier_fee_from_cash boolean not null default false,
  add column courier_paid_failed_runs boolean not null default true,
  add column location_lat double precision,
  add column location_lng double precision,
  add constraint restaurants_location_check check (
    (location_lat is null) = (location_lng is null)
    and (location_lat is null or (location_lat between -90 and 90 and location_lng between -180 and 180)));

-- Couriers
create table public.couriers (
 id uuid primary key default gen_random_uuid(),
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 name text not null check (length(trim(name)) between 2 and 60),
 phone text,
 fee_cents integer not null default 0 check (fee_cents between 0 and 100000),
 active boolean not null default true,
 created_at timestamptz not null default now(),
 last_lat double precision,
 last_lng double precision,
 last_accuracy_m real,
 last_seen_at timestamptz,
 unique (restaurant_id, id)
);

create table public.courier_devices (
 id uuid primary key default gen_random_uuid(),
 courier_id uuid not null references public.couriers(id) on delete cascade,
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 token_hash text not null unique,
 platform text not null check (platform in ('android','web')),
 created_at timestamptz not null default now(),
 last_used_at timestamptz,
 revoked_at timestamptz,
 unique (restaurant_id, id),
 foreign key (restaurant_id, courier_id) references public.couriers(restaurant_id, id) on delete cascade
);
create index courier_devices_courier on public.courier_devices(courier_id);

create table public.courier_pairing_codes (
 code text primary key check (code ~ '^[0-9]{6}$'),
 courier_id uuid not null references public.couriers(id) on delete cascade,
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 expires_at timestamptz not null,
 used_at timestamptz,
 created_at timestamptz not null default now()
);

create table public.courier_pair_attempts (
 ip_hash text not null,
 window_start timestamptz not null,
 hits integer not null default 0,
 primary key (ip_hash, window_start)
);

-- Delivery runs
create table public.delivery_runs (
 id uuid primary key default gen_random_uuid(),
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 courier_id uuid not null,
 status text not null default 'atribuida' check (status in ('atribuida','em_rota','concluida','cancelada')),
 created_at timestamptz not null default now(),
 started_at timestamptz,
 finished_at timestamptz,
 unique (restaurant_id, id),
 foreign key (restaurant_id, courier_id) references public.couriers(restaurant_id, id) on delete cascade
);
create unique index delivery_runs_one_open on public.delivery_runs(restaurant_id, courier_id) where status in ('atribuida','em_rota');

alter table public.orders
  add column run_id uuid,
  add column courier_fee_cents integer check (courier_fee_cents is null or courier_fee_cents between 0 and 100000),
  add column out_at timestamptz,
  add column delivered_at timestamptz,
  add column delivery_issue text check (delivery_issue is null or length(delivery_issue) <= 200),
  add constraint orders_run_fk foreign key (restaurant_id, run_id) references public.delivery_runs(restaurant_id, id);
create index orders_run on public.orders(run_id) where run_id is not null;

alter table public.order_status_events
  add column actor_courier_id uuid references public.couriers(id) on delete set null;

create table public.courier_locations (
 id bigint generated always as identity primary key,
 run_id uuid not null,
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 courier_id uuid not null,
 lat double precision not null check (lat between -90 and 90),
 lng double precision not null check (lng between -180 and 180),
 accuracy_m real,
 recorded_at timestamptz not null,
 received_at timestamptz not null default now(),
 foreign key (restaurant_id, run_id) references public.delivery_runs(restaurant_id, id) on delete cascade,
 foreign key (restaurant_id, courier_id) references public.couriers(restaurant_id, id) on delete cascade
);
create index courier_locations_run on public.courier_locations(run_id, recorded_at);
create index courier_locations_received on public.courier_locations(received_at);

create table public.courier_settlements (
 id uuid primary key default gen_random_uuid(),
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 courier_id uuid not null,
 fee_from_cash boolean not null,
 paid_failed_runs boolean not null,
 failed_runs integer not null default 0 check (failed_runs >= 0),
 cash_received_cents integer not null default 0,
 day date not null,
 deliveries integer not null default 0 check (deliveries >= 0),
 fees_cents integer not null default 0 check (fees_cents >= 0),
 cash_to_return_cents integer not null default 0,
 finance_entry_id uuid references public.finance_entries(id) on delete set null,
 settled_at timestamptz not null default now(),
 settled_by uuid references auth.users(id) on delete set null,
 unique (restaurant_id, courier_id, day),
 foreign key (restaurant_id, courier_id) references public.couriers(restaurant_id, id) on delete cascade
);

-- Finance category
alter table public.finance_entries drop constraint finance_entries_category_check;
alter table public.finance_entries add constraint finance_entries_category_check
  check (category in ('insumos','embalagens','funcionarios','aluguel','contas','marketing','impostos','outros','entregadores'));

-- RLS
do $$ declare t text; begin
 foreach t in array array['couriers','courier_devices','courier_pairing_codes','courier_pair_attempts','delivery_runs','courier_locations','courier_settlements'] loop
  execute format('alter table public.%I enable row level security', t);
  execute format('revoke all on public.%I from anon, authenticated', t);
 end loop;
end $$;
grant select on public.couriers, public.delivery_runs, public.courier_locations, public.courier_settlements to authenticated;
-- token_hash is never readable by API roles.
grant select (id, courier_id, restaurant_id, platform, created_at, last_used_at, revoked_at) on public.courier_devices to authenticated;
create policy member_read on public.couriers for select to authenticated using (is_member(restaurant_id));
create policy member_read on public.delivery_runs for select to authenticated using (is_member(restaurant_id));
create policy member_read on public.courier_locations for select to authenticated using (is_member(restaurant_id));
create policy owner_read on public.courier_devices for select to authenticated using (is_member(restaurant_id, true));
create policy owner_read on public.courier_settlements for select to authenticated using (is_member(restaurant_id, true));

-- Shared transition rule: staff (advance_order) and couriers (security definer RPCs) both go through it.
create or replace function public.apply_order_transition(p_restaurant uuid,p_order uuid,p_expected text,p_status text,p_reason text,p_estimate integer,p_actor uuid,p_courier uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare existing orders; with_reason boolean; v_run delivery_runs; sibling record; pre_run uuid;
begin
 -- Fixed lock order (run, then its orders by id, then the order) so concurrent calls on orders of one run cannot deadlock.
 select run_id into pre_run from orders where id=p_order and restaurant_id=p_restaurant;
 if pre_run is not null then
  perform 1 from delivery_runs where id=pre_run and restaurant_id=p_restaurant for update;
  perform 1 from orders where run_id=pre_run and restaurant_id=p_restaurant order by id for update;
 end if;
 select * into existing from orders where id=p_order and restaurant_id=p_restaurant for update;
 if not found or existing.status<>p_expected or existing.run_id is distinct from pre_run then raise exception 'STALE_ORDER'; end if;
 with_reason:=length(trim(coalesce(p_reason,'')))>=3;
 if not (
  (existing.status='aguardando_pagamento' and p_status='recebido')
  or (existing.status='aguardando_aceite' and p_status='recebido' and p_estimate is not null)
  or (existing.status='aguardando_aceite' and p_status='recusado' and with_reason)
  or (existing.status='recebido' and p_status='em_preparo')
  or (existing.status='em_preparo' and p_status='pronto')
  or (existing.status='pronto' and p_status='entregue' and existing.fulfillment<>'entrega')
  or (existing.status='pronto' and p_status='saiu_para_entrega' and existing.fulfillment='entrega')
  or (existing.status='saiu_para_entrega' and p_status='entregue')
  or (existing.status in ('aguardando_pagamento','recebido','em_preparo','saiu_para_entrega') and p_status='cancelado' and with_reason)
  or (existing.status='pronto' and p_status='cancelado' and with_reason)
  or (existing.status='saiu_para_entrega' and p_status='pronto' and with_reason)
 ) then raise exception 'INVALID_TRANSITION'; end if;
 update orders set status=p_status,
  cancellation_reason=case when p_status in ('cancelado','recusado') then p_reason else null end,
  estimate_minutes=coalesce(p_estimate,
   case when existing.status='aguardando_pagamento' and existing.fulfillment='entrega' then
    (select least(z.estimate_minutes,180) from order_addresses a join delivery_zones z on z.id=a.zone_id and z.restaurant_id=a.restaurant_id where a.order_id=p_order)
   end,
   estimate_minutes)
 where id=p_order;
 insert into order_status_events(restaurant_id,order_id,status,actor_id,actor_courier_id,reason) values(p_restaurant,p_order,p_status,p_actor,p_courier,p_reason);

 -- Run bookkeeping
 if p_status='saiu_para_entrega' and existing.run_id is not null then
  update orders set out_at=now() where id=p_order;
  select * into v_run from delivery_runs where id=existing.run_id and restaurant_id=p_restaurant for update;
  if found and v_run.status='atribuida' then
   update delivery_runs set status='em_rota',started_at=now() where id=v_run.id;
   for sibling in select id from orders where run_id=v_run.id and restaurant_id=p_restaurant and status='pronto' and id<>p_order order by id loop
    update orders set status='saiu_para_entrega',out_at=now() where id=sibling.id;
    insert into order_status_events(restaurant_id,order_id,status,actor_id,actor_courier_id) values(p_restaurant,sibling.id,'saiu_para_entrega',p_actor,p_courier);
   end loop;
  end if;
 elsif p_status='entregue' then
  update orders set delivered_at=now() where id=p_order;
 elsif p_status='pronto' and existing.status='saiu_para_entrega' then
  update orders set run_id=null,courier_fee_cents=null,out_at=null,delivery_issue=null where id=p_order;
 elsif p_status='cancelado' and existing.status='pronto' and existing.run_id is not null then
  update orders set run_id=null,courier_fee_cents=null where id=p_order;
 end if;

 -- Close the run when nothing is left to dispatch or deliver.
 if existing.run_id is not null then
  select * into v_run from delivery_runs where id=existing.run_id and restaurant_id=p_restaurant for update;
  if found and v_run.status in ('atribuida','em_rota')
   and not exists(select 1 from orders where run_id=v_run.id and status in ('pronto','saiu_para_entrega')) then
   update delivery_runs set status=case when started_at is null then 'cancelada' else 'concluida' end,finished_at=now() where id=v_run.id;
   update couriers set last_lat=null,last_lng=null,last_accuracy_m=null,last_seen_at=null where id=v_run.courier_id and restaurant_id=p_restaurant;
  end if;
 end if;
 return jsonb_build_object('id',p_order,'status',p_status);
end $$;
revoke all on function public.apply_order_transition(uuid,uuid,text,text,text,integer,uuid,uuid) from public,anon,authenticated;
grant execute on function public.apply_order_transition(uuid,uuid,text,text,text,integer,uuid,uuid) to service_role;

create or replace function public.advance_order(p_restaurant uuid,p_order uuid,p_expected text,p_status text,p_reason text default null,p_estimate integer default null) returns jsonb
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 return public.apply_order_transition(p_restaurant,p_order,p_expected,p_status,p_reason,p_estimate,auth.uid(),null);
end $$;
revoke all on function public.advance_order(uuid,uuid,text,text,text,integer) from public,anon;
grant execute on function public.advance_order(uuid,uuid,text,text,text,integer) to authenticated;
