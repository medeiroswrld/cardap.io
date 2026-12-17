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

-- ---------------------------------------------------------------------------
-- Owner and staff RPCs. Lock order everywhere: run, then the run's orders by id, then other orders by id.
-- ---------------------------------------------------------------------------

create or replace function public.save_courier(p_restaurant uuid,p_id uuid,p_name text,p_phone text,p_fee integer,p_active boolean) returns uuid
language plpgsql security definer set search_path=public as $$
declare v_name text:=trim(coalesce(p_name,'')); v_phone text:=nullif(trim(coalesce(p_phone,'')),''); v_id uuid;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if length(v_name) not between 2 and 60 or p_fee is null or p_fee not between 0 and 100000
  or p_active is null or (v_phone is not null and length(v_phone) not between 8 and 20) then raise exception 'INVALID_INPUT'; end if;
 if p_id is null then
  insert into couriers(restaurant_id,name,phone,fee_cents,active) values(p_restaurant,v_name,v_phone,p_fee,p_active) returning id into v_id;
 else
  update couriers set name=v_name,phone=v_phone,fee_cents=p_fee,active=p_active where id=p_id and restaurant_id=p_restaurant returning id into v_id;
  if v_id is null then raise exception 'INVALID_INPUT'; end if;
 end if;
 return v_id;
end $$;

create or replace function public.remove_courier(p_restaurant uuid,p_id uuid) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 perform 1 from couriers where id=p_id and restaurant_id=p_restaurant for update;
 if not found then raise exception 'INVALID_INPUT'; end if;
 if exists(select 1 from delivery_runs where courier_id=p_id and restaurant_id=p_restaurant and status in ('atribuida','em_rota')) then raise exception 'COURIER_BUSY'; end if;
 -- Anonymise instead of deleting: orders, runs and status events keep their references.
 update couriers set name='Entregador removido',phone=null,active=false,last_lat=null,last_lng=null,last_accuracy_m=null,last_seen_at=null where id=p_id;
 update courier_devices set revoked_at=coalesce(revoked_at,now()) where courier_id=p_id and restaurant_id=p_restaurant;
 delete from courier_pairing_codes where courier_id=p_id;
end $$;

create or replace function public.create_pairing_code(p_restaurant uuid,p_courier uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare v_code text; v_exp timestamptz:=now()+interval '10 minutes'; tries int:=0;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if not exists(select 1 from couriers where id=p_courier and restaurant_id=p_restaurant and active) then raise exception 'INVALID_INPUT'; end if;
 -- code is the primary key, so only live (unexpired, unused) codes may remain.
 delete from courier_pairing_codes where expires_at<=now() or used_at is not null;
 loop
  tries:=tries+1;
  if tries>20 then raise exception 'INVALID_INPUT'; end if;
  v_code:=lpad((('x'||substr(gen_random_uuid()::text,1,8))::bit(32)::bigint % 1000000)::text,6,'0');
  insert into courier_pairing_codes(code,courier_id,restaurant_id,expires_at) values(v_code,p_courier,p_restaurant,v_exp) on conflict (code) do nothing;
  exit when found;
 end loop;
 return jsonb_build_object('code',v_code,'expires_at',v_exp);
end $$;

create or replace function public.revoke_courier_device(p_restaurant uuid,p_device uuid) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 update courier_devices set revoked_at=coalesce(revoked_at,now()) where id=p_device and restaurant_id=p_restaurant;
 if not found then raise exception 'INVALID_INPUT'; end if;
end $$;

create or replace function public.assign_run(p_restaurant uuid,p_courier uuid,p_orders uuid[]) returns uuid
language plpgsql security definer set search_path=public as $$
declare v_ids uuid[]; v_fee integer; v_run uuid; v_ok integer;
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 select array_agg(distinct x) into v_ids from unnest(coalesce(p_orders,'{}')) x;
 if v_ids is null or cardinality(v_ids)>50 then raise exception 'INVALID_INPUT'; end if;
 select fee_cents into v_fee from couriers where id=p_courier and restaurant_id=p_restaurant and active for share; -- conflicts with remove_courier/save_courier row locks
 if not found then raise exception 'INVALID_INPUT'; end if;
 -- No run exists yet: lock the requested orders by id, then create the run.
 perform 1 from orders where id=any(v_ids) and restaurant_id=p_restaurant order by id for update;
 select count(*) into v_ok from orders where id=any(v_ids) and restaurant_id=p_restaurant and fulfillment='entrega' and status='pronto' and run_id is null;
 if v_ok<>cardinality(v_ids) then raise exception 'ORDER_NOT_DISPATCHABLE'; end if;
 if exists(select 1 from delivery_runs where restaurant_id=p_restaurant and courier_id=p_courier and status in ('atribuida','em_rota')) then raise exception 'COURIER_BUSY'; end if;
 begin
  insert into delivery_runs(restaurant_id,courier_id) values(p_restaurant,p_courier) returning id into v_run;
 exception when unique_violation then raise exception 'COURIER_BUSY';
 end;
 update orders set run_id=v_run,courier_fee_cents=v_fee where id=any(v_ids) and restaurant_id=p_restaurant;
 return v_run;
end $$;

create or replace function public.unassign_run(p_restaurant uuid,p_run uuid) returns void
language plpgsql security definer set search_path=public as $$
declare v_run delivery_runs;
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 select * into v_run from delivery_runs where id=p_run and restaurant_id=p_restaurant for update;
 if not found then raise exception 'INVALID_INPUT'; end if;
 if v_run.status<>'atribuida' then raise exception 'RUN_NOT_ACTIVE'; end if;
 perform 1 from orders where run_id=p_run and restaurant_id=p_restaurant order by id for update;
 update orders set run_id=null,courier_fee_cents=null where run_id=p_run and restaurant_id=p_restaurant;
 update delivery_runs set status='cancelada',finished_at=now() where id=p_run;
end $$;

create or replace function public.retry_delivery_issue(p_restaurant uuid,p_order uuid) returns void
language plpgsql security definer set search_path=public as $$
declare v_run uuid;
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 select run_id into v_run from orders where id=p_order and restaurant_id=p_restaurant;
 if not found then raise exception 'INVALID_INPUT'; end if;
 if v_run is not null then
  perform 1 from delivery_runs where id=v_run and restaurant_id=p_restaurant for update;
  perform 1 from orders where run_id=v_run and restaurant_id=p_restaurant order by id for update;
 else
  perform 1 from orders where id=p_order and restaurant_id=p_restaurant for update;
 end if;
 update orders set delivery_issue=null where id=p_order and restaurant_id=p_restaurant;
end $$;

create or replace function public.save_courier_rules(p_restaurant uuid,p_fee_from_cash boolean,p_paid_failed boolean) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if p_fee_from_cash is null or p_paid_failed is null then raise exception 'INVALID_INPUT'; end if;
 update restaurants set courier_fee_from_cash=p_fee_from_cash,courier_paid_failed_runs=p_paid_failed where id=p_restaurant;
end $$;

create or replace function public.save_restaurant_location(p_restaurant uuid,p_lat double precision,p_lng double precision) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if (p_lat is null)<>(p_lng is null) or (p_lat is not null and (p_lat not between -90 and 90 or p_lng not between -180 and 180)) then raise exception 'INVALID_INPUT'; end if;
 update restaurants set location_lat=p_lat,location_lng=p_lng where id=p_restaurant;
end $$;

do $$ declare f text; begin
 foreach f in array array[
  'save_courier(uuid,uuid,text,text,integer,boolean)','remove_courier(uuid,uuid)','create_pairing_code(uuid,uuid)',
  'revoke_courier_device(uuid,uuid)','assign_run(uuid,uuid,uuid[])','unassign_run(uuid,uuid)','retry_delivery_issue(uuid,uuid)',
  'save_courier_rules(uuid,boolean,boolean)','save_restaurant_location(uuid,double precision,double precision)'] loop
  execute format('revoke all on function public.%s from public, anon', f);
  execute format('grant execute on function public.%s to authenticated', f);
 end loop;
end $$;
