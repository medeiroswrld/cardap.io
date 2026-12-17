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
 last_push_at timestamptz,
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
declare v_name text:=trim(coalesce(p_name,'')); v_phone text:=nullif(trim(coalesce(p_phone,'')),''); v_id uuid; v_cur couriers;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if length(v_name) not between 2 and 60 or p_fee is null or p_fee not between 0 and 100000
  or p_active is null or (v_phone is not null and length(v_phone) not between 8 and 20) then raise exception 'INVALID_INPUT'; end if;
 if p_id is null then
  insert into couriers(restaurant_id,name,phone,fee_cents,active) values(p_restaurant,v_name,v_phone,p_fee,p_active) returning id into v_id;
 else
  select * into v_cur from couriers where id=p_id and restaurant_id=p_restaurant for update;
  if not found then raise exception 'INVALID_INPUT'; end if;
  -- An anonymised (removed) courier stays removed.
  if v_cur.name='Entregador removido' and v_cur.phone is null and not v_cur.active then raise exception 'INVALID_INPUT'; end if;
  if not p_active and exists(select 1 from delivery_runs where courier_id=p_id and restaurant_id=p_restaurant and status in ('atribuida','em_rota')) then raise exception 'COURIER_BUSY'; end if;
  update couriers set name=v_name,phone=v_phone,fee_cents=p_fee,active=p_active where id=p_id;
  v_id:=p_id;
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

-- ---------------------------------------------------------------------------
-- Courier device RPCs (service_role only). The API layer hashes the bearer token (SHA-256 hex).
-- Lock order: device row, then run, then the run's orders by id, then orders, then the courier row.
-- ---------------------------------------------------------------------------

-- Authenticates a device and stamps last_used_at (this also takes the device row lock for the transaction).
create or replace function public.courier_auth(p_token_hash text) returns courier_devices
language plpgsql security definer set search_path=public as $$
declare d courier_devices;
begin
 select * into d from courier_devices where token_hash=p_token_hash and revoked_at is null for update;
 if not found then raise exception 'COURIER_TOKEN_INVALID'; end if;
 if not exists(select 1 from couriers where id=d.courier_id and restaurant_id=d.restaurant_id and active) then raise exception 'COURIER_TOKEN_INVALID'; end if;
 update courier_devices set last_used_at=now() where id=d.id;
 return d;
end $$;

-- Same condition that pauses orders (stateBlocks in plans.ts): billing not in good standing => CLOSED, like order placement.
create or replace function public.courier_assert_open(p_restaurant uuid) returns void
language plpgsql security definer set search_path=public as $$
begin
 if restaurant_billing_state(p_restaurant) in ('pendente','bloqueado','cancelado') then raise exception 'CLOSED'; end if;
end $$;

create or replace function public.courier_pair(p_code text,p_token_hash text,p_ip_hash text,p_platform text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare v_code courier_pairing_codes; v_courier couriers; v_rest restaurants; v_dev uuid; v_hits integer;
begin
 if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' or p_ip_hash is null or length(p_ip_hash) not between 8 and 128
  or p_platform is null or p_platform not in ('android','web') then raise exception 'INVALID_INPUT'; end if;
 perform pg_advisory_xact_lock(hashtextextended('courier_pair:'||p_ip_hash,0));
 delete from courier_pair_attempts where window_start<now()-interval '1 day';
 select coalesce(sum(hits),0) into v_hits from courier_pair_attempts where ip_hash=p_ip_hash and window_start>now()-interval '10 minutes';
 if v_hits>=10 then raise exception 'RATE_LIMITED'; end if;
 insert into courier_pair_attempts(ip_hash,window_start,hits) values(p_ip_hash,date_trunc('minute',now()),1)
  on conflict (ip_hash,window_start) do update set hits=courier_pair_attempts.hits+1;
 -- A failed attempt must keep its count, so a wrong code is returned as {error} instead of raised (a raise would roll the count back).
 select * into v_code from courier_pairing_codes where code=coalesce(p_code,'') and used_at is null and expires_at>now() for update;
 if not found then return jsonb_build_object('error','PAIRING_CODE_INVALID'); end if;
 select * into v_courier from couriers where id=v_code.courier_id and restaurant_id=v_code.restaurant_id and active for share;
 if not found then return jsonb_build_object('error','PAIRING_CODE_INVALID'); end if;
 select * into v_rest from restaurants where id=v_code.restaurant_id;
 update courier_pairing_codes set used_at=now() where code=v_code.code;
 insert into courier_devices(courier_id,restaurant_id,token_hash,platform,last_used_at) values(v_courier.id,v_courier.restaurant_id,p_token_hash,p_platform,now()) returning id into v_dev;
 return jsonb_build_object('device_id',v_dev,
  'restaurant',jsonb_build_object('id',v_rest.id,'name',v_rest.name,'logo_url',v_rest.menu_theme->>'logo_url'),
  'courier',jsonb_build_object('id',v_courier.id,'name',v_courier.name));
end $$;

create or replace function public.courier_me(p_token_hash text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare d courier_devices; v_rest restaurants; v_courier couriers; v_run delivery_runs; v_orders jsonb; v_out jsonb;
begin
 d:=courier_auth(p_token_hash);
 select * into v_rest from restaurants where id=d.restaurant_id;
 select * into v_courier from couriers where id=d.courier_id;
 select * into v_run from delivery_runs where courier_id=d.courier_id and restaurant_id=d.restaurant_id and status in ('atribuida','em_rota');
 if found then
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',o.id,'number',o.number,'status',o.status,'customer_name',o.customer_name,'customer_phone',o.customer_phone,
    'street',a.street,'address_number',a.number,'complement',a.complement,'reference',a.reference,'zone_name',a.zone_name,
    'payment_method',o.payment_method,'total_cents',o.total_cents,'change_for_cents',o.change_for_cents,
    'pix_paid',exists(select 1 from order_status_events e where e.order_id=o.id and e.status='aguardando_pagamento'),
    'delivery_issue',o.delivery_issue) order by o.created_at,o.id),'[]'::jsonb) into v_orders
  from orders o left join order_addresses a on a.order_id=o.id
  where o.run_id=v_run.id and o.restaurant_id=d.restaurant_id and o.status in ('pronto','saiu_para_entrega');
  v_out:=jsonb_build_object('id',v_run.id,'status',v_run.status,'orders',v_orders);
 end if;
 return jsonb_build_object('restaurant',jsonb_build_object('id',v_rest.id,'name',v_rest.name),
  'courier',jsonb_build_object('name',v_courier.name),
  'tracking',restaurant_plan(d.restaurant_id)='profissional','run',v_out);
end $$;

create or replace function public.courier_start_run(p_token_hash text,p_run uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare d courier_devices; v_run delivery_runs; v_order uuid;
begin
 d:=courier_auth(p_token_hash);
 perform courier_assert_open(d.restaurant_id);
 select * into v_run from delivery_runs where id=p_run and restaurant_id=d.restaurant_id and courier_id=d.courier_id for update;
 if not found then raise exception 'COURIER_TOKEN_INVALID'; end if;
 if v_run.status<>'atribuida' then raise exception 'RUN_NOT_ACTIVE'; end if;
 perform 1 from orders where run_id=p_run and restaurant_id=d.restaurant_id order by id for update;
 select id into v_order from orders where run_id=p_run and restaurant_id=d.restaurant_id and status='pronto' order by id limit 1;
 if v_order is null then raise exception 'RUN_NOT_ACTIVE'; end if;
 -- Run bookkeeping moves the other orders of the run out as well.
 perform apply_order_transition(d.restaurant_id,v_order,'pronto','saiu_para_entrega',null,null,null,d.courier_id);
 return jsonb_build_object('id',p_run,'status','em_rota');
end $$;

create or replace function public.courier_finish_order(p_token_hash text,p_order uuid,p_result text,p_reason text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare d courier_devices; v_run delivery_runs; v_pre uuid; v_ord orders; v_issue text:=trim(coalesce(p_reason,''));
begin
 d:=courier_auth(p_token_hash);
 -- Deliberately NOT gated by courier_assert_open: food already out must be markable as delivered even when billing blocks new work.
 if p_result is null or p_result not in ('entregue','problema') then raise exception 'INVALID_INPUT'; end if;
 if p_result='problema' and length(v_issue) not between 3 and 200 then raise exception 'INVALID_INPUT'; end if;
 select run_id into v_pre from orders where id=p_order and restaurant_id=d.restaurant_id;
 -- The device is valid here, so a missing/foreign/returned-to-store order is a stale screen (409), never a token failure (401).
 if v_pre is null then raise exception 'RUN_NOT_ACTIVE'; end if;
 select * into v_run from delivery_runs where id=v_pre and restaurant_id=d.restaurant_id and courier_id=d.courier_id for update;
 if not found then raise exception 'RUN_NOT_ACTIVE'; end if;
 if v_run.status<>'em_rota' then raise exception 'RUN_NOT_ACTIVE'; end if;
 perform 1 from orders where run_id=v_pre and restaurant_id=d.restaurant_id order by id for update;
 select * into v_ord from orders where id=p_order and restaurant_id=d.restaurant_id;
 if v_ord.run_id is distinct from v_pre or v_ord.status<>'saiu_para_entrega' then raise exception 'RUN_NOT_ACTIVE'; end if;
 if p_result='entregue' then
  return apply_order_transition(d.restaurant_id,p_order,'saiu_para_entrega','entregue',null,null,null,d.courier_id);
 end if;
 update orders set delivery_issue=v_issue where id=p_order;
 return jsonb_build_object('id',p_order,'status',v_ord.status,'delivery_issue',v_issue);
end $$;

create or replace function public.courier_push_locations(p_token_hash text,p_run uuid,p_points jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare d courier_devices; v_run delivery_runs; v_accepted integer:=0; v_lat double precision; v_lng double precision; v_acc real; v_rec timestamptz;
begin
 d:=courier_auth(p_token_hash);
 perform courier_assert_open(d.restaurant_id);
 if restaurant_plan(d.restaurant_id)<>'profissional' then raise exception 'TRACKING_NOT_IN_PLAN'; end if;
 if p_points is null or jsonb_typeof(p_points)<>'array' or jsonb_array_length(p_points)>50 then raise exception 'INVALID_INPUT'; end if;
 -- Run first (shared), then the courier row below: same order as apply_order_transition (run, orders, courier).
 select * into v_run from delivery_runs where id=p_run and restaurant_id=d.restaurant_id and courier_id=d.courier_id for share;
 if not found then raise exception 'COURIER_TOKEN_INVALID'; end if;
 if v_run.status<>'em_rota' then raise exception 'RUN_NOT_ACTIVE'; end if;
 if d.last_push_at is not null and d.last_push_at>now()-interval '3 seconds' then raise exception 'LOCATION_THROTTLED'; end if;
 update courier_devices set last_push_at=now() where id=d.id;
 with raw as (
  select x.lat,x.lng,x.accuracy_m,x.recorded_at from jsonb_to_recordset(p_points) as x(lat double precision,lng double precision,accuracy_m real,recorded_at timestamptz)
 ), ok as (
  -- Only between "Saí" and now, at most 2 h old, at most 1 min in the future.
  select lat,lng,case when accuracy_m>=0 then accuracy_m end accuracy_m,recorded_at from raw
  where lat between -90 and 90 and lng between -180 and 180 and recorded_at is not null
   and recorded_at<=now()+interval '1 minute' and recorded_at>=now()-interval '2 hours' and recorded_at>=coalesce(v_run.started_at,now())
 ), ins as (
  insert into courier_locations(run_id,restaurant_id,courier_id,lat,lng,accuracy_m,recorded_at)
  select p_run,d.restaurant_id,d.courier_id,lat,lng,accuracy_m,recorded_at from ok returning 1
 )
 select (select count(*) from ins), l.lat, l.lng, l.accuracy_m, l.recorded_at
  into v_accepted, v_lat, v_lng, v_acc, v_rec
 from (select 1) one left join lateral (select * from ok order by recorded_at desc limit 1) l on true;
 if v_rec is not null then
  update couriers set last_lat=v_lat,last_lng=v_lng,last_accuracy_m=v_acc,last_seen_at=v_rec
   where id=d.courier_id and restaurant_id=d.restaurant_id and (last_seen_at is null or last_seen_at<v_rec);
 end if;
 return jsonb_build_object('accepted',v_accepted);
end $$;

do $$ declare f text; begin
 foreach f in array array[
  'courier_auth(text)','courier_assert_open(uuid)','courier_pair(text,text,text,text)','courier_me(text)','courier_start_run(text,uuid)',
  'courier_finish_order(text,uuid,text,text)','courier_push_locations(text,uuid,jsonb)'] loop
  execute format('revoke all on function public.%s from public, anon, authenticated', f);
  execute format('grant execute on function public.%s to service_role', f);
 end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Live view, settlement and purge.
-- ---------------------------------------------------------------------------

-- Plan gate shared by live view and settlement (checked after membership so outsiders learn nothing).
create or replace function public.courier_require_tracking_plan(p_restaurant uuid) returns void
language plpgsql security definer set search_path=public as $$
begin
 if restaurant_plan(p_restaurant)<>'profissional' then raise exception 'PLAN_REQUIRED'; end if;
end $$;

-- Day figures of one courier, derived from orders. Day = restaurant-local calendar date of delivered_at
-- (failed runs: of the cancellation event). A failed run is an order cancelled after out_at while still in a run.
create or replace function public.courier_day_figures(p_restaurant uuid,p_courier uuid,p_day date,p_paid_failed boolean,p_fee_from_cash boolean)
returns table(deliveries integer,failed_runs integer,fees_cents integer,cash_received_cents integer,cash_to_return_cents integer)
language plpgsql stable security definer set search_path=public as $$
declare tz text; v_del integer; v_fee_del bigint; v_cash bigint; v_failed integer; v_fee_failed bigint; v_fees bigint;
begin
 select timezone into tz from restaurants where id=p_restaurant;
 select count(*),coalesce(sum(coalesce(o.courier_fee_cents,0)),0),coalesce(sum(o.total_cents) filter (where o.payment_method='dinheiro'),0)
  into v_del,v_fee_del,v_cash
 from orders o join delivery_runs r on r.id=o.run_id and r.restaurant_id=o.restaurant_id
 where o.restaurant_id=p_restaurant and r.courier_id=p_courier and o.status='entregue' and o.delivered_at is not null
  and (o.delivered_at at time zone tz)::date=p_day;
 select count(*),coalesce(sum(coalesce(o.courier_fee_cents,0)),0) into v_failed,v_fee_failed
 from orders o join delivery_runs r on r.id=o.run_id and r.restaurant_id=o.restaurant_id
 where o.restaurant_id=p_restaurant and r.courier_id=p_courier and o.status='cancelado' and o.out_at is not null
  and (select (max(e.created_at) at time zone tz)::date from order_status_events e where e.order_id=o.id and e.status='cancelado')=p_day;
 v_fees:=v_fee_del+case when p_paid_failed then v_fee_failed else 0 end;
 return query select v_del,v_failed,v_fees::integer,v_cash::integer,(v_cash-case when p_fee_from_cash then v_fees else 0 end)::integer;
end $$;
revoke all on function public.courier_require_tracking_plan(uuid) from public, anon, authenticated;
revoke all on function public.courier_day_figures(uuid,uuid,date,boolean,boolean) from public, anon, authenticated;

create or replace function public.couriers_live(p_restaurant uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare v_rest restaurants; v_couriers jsonb; v_trails jsonb;
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 perform courier_require_tracking_plan(p_restaurant);
 select * into v_rest from restaurants where id=p_restaurant;
 select coalesce(jsonb_agg(jsonb_build_object(
   'id',c.id,'name',c.name,'last_lat',c.last_lat,'last_lng',c.last_lng,'last_seen_at',c.last_seen_at,
   'run',(select jsonb_build_object('id',r.id,'status',r.status,'started_at',r.started_at,'orders',coalesce((
      select jsonb_agg(jsonb_build_object('id',o.id,'number',o.number,'status',o.status,'zone_name',a.zone_name,
        'created_at',o.created_at,'estimate_minutes',o.estimate_minutes,'out_at',o.out_at,'delivery_issue',o.delivery_issue) order by o.created_at,o.id)
      from orders o left join order_addresses a on a.order_id=o.id
      where o.run_id=r.id and o.restaurant_id=p_restaurant and o.status in ('pronto','saiu_para_entrega')),'[]'::jsonb))
     from delivery_runs r where r.courier_id=c.id and r.restaurant_id=p_restaurant and r.status in ('atribuida','em_rota'))
  ) order by c.name,c.id),'[]'::jsonb) into v_couriers
 from couriers c where c.restaurant_id=p_restaurant and c.active;
 -- Trails: open runs, last 24 h, at most 500 points per run (evenly sampled, in time order).
 select coalesce(jsonb_agg(jsonb_build_object('run_id',t.run_id,'points',t.points)),'[]'::jsonb) into v_trails
 from (
  select s.run_id,jsonb_agg(jsonb_build_array(s.lat,s.lng) order by s.recorded_at,s.id) points
  from (
   select l.run_id,l.lat,l.lng,l.recorded_at,l.id,
    row_number() over (partition by l.run_id order by l.recorded_at,l.id) rn,
    count(*) over (partition by l.run_id) cnt
   from courier_locations l join delivery_runs r on r.id=l.run_id and r.restaurant_id=l.restaurant_id
   where l.restaurant_id=p_restaurant and r.status in ('atribuida','em_rota') and l.recorded_at>=now()-interval '24 hours'
  ) s
  where (s.rn-1)%greatest(1,ceil(s.cnt/500.0)::int)=0
  group by s.run_id
 ) t;
 return jsonb_build_object('restaurant',jsonb_build_object('lat',v_rest.location_lat,'lng',v_rest.location_lng),
  'couriers',v_couriers,'trails',v_trails);
end $$;

create or replace function public.courier_day_summary(p_restaurant uuid,p_day date) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare v_rest restaurants; v_out jsonb;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 perform courier_require_tracking_plan(p_restaurant);
 if p_day is null then raise exception 'INVALID_INPUT'; end if;
 select * into v_rest from restaurants where id=p_restaurant;
 select coalesce(jsonb_agg(jsonb_build_object(
   'courier_id',x.id,'name',x.name,'fee_per_delivery_cents',x.fee_cents,
   'deliveries',x.deliveries,'failed_runs',x.failed_runs,'fees_cents',x.fees_cents,
   'cash_received_cents',x.cash_received_cents,'cash_to_return_cents',x.cash_to_return_cents,
   'settled',x.settlement_id is not null,'settlement_id',x.settlement_id) order by x.name,x.id),'[]'::jsonb) into v_out
 from (
  select c.id,c.name,c.fee_cents,s.id settlement_id,
   coalesce(s.deliveries,f.deliveries) deliveries,coalesce(s.failed_runs,f.failed_runs) failed_runs,
   coalesce(s.fees_cents,f.fees_cents) fees_cents,coalesce(s.cash_received_cents,f.cash_received_cents) cash_received_cents,
   coalesce(s.cash_to_return_cents,f.cash_to_return_cents) cash_to_return_cents,c.active
  from couriers c
  left join courier_settlements s on s.restaurant_id=c.restaurant_id and s.courier_id=c.id and s.day=p_day
  cross join lateral courier_day_figures(p_restaurant,c.id,p_day,v_rest.courier_paid_failed_runs,v_rest.courier_fee_from_cash) f
  where c.restaurant_id=p_restaurant
 ) x
 where x.active or x.settlement_id is not null or x.deliveries>0 or x.failed_runs>0;
 return v_out;
end $$;

create or replace function public.settle_courier_day(p_restaurant uuid,p_courier uuid,p_day date) returns uuid
language plpgsql security definer set search_path=public as $$
declare v_rest restaurants; v_name text; f record; v_entry uuid; v_id uuid;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 perform courier_require_tracking_plan(p_restaurant);
 if p_day is null then raise exception 'INVALID_INPUT'; end if;
 -- The courier row serialises concurrent settles/undos of the same courier (orders are not locked).
 select name into v_name from couriers where id=p_courier and restaurant_id=p_restaurant for update;
 if not found then raise exception 'INVALID_INPUT'; end if;
 if exists(select 1 from courier_settlements where restaurant_id=p_restaurant and courier_id=p_courier and day=p_day) then raise exception 'ALREADY_SETTLED'; end if;
 select * into v_rest from restaurants where id=p_restaurant;
 select * into f from courier_day_figures(p_restaurant,p_courier,p_day,v_rest.courier_paid_failed_runs,v_rest.courier_fee_from_cash);
 if f.fees_cents>0 then
  insert into finance_entries(restaurant_id,kind,description,category,amount_cents,entry_date,paid_at)
  values(p_restaurant,'expense',left('Entregador '||v_name||' '||to_char(p_day,'DD/MM'),80),'entregadores',f.fees_cents,p_day,p_day)
  returning id into v_entry;
 end if;
 insert into courier_settlements(restaurant_id,courier_id,fee_from_cash,paid_failed_runs,failed_runs,cash_received_cents,day,deliveries,fees_cents,cash_to_return_cents,finance_entry_id,settled_by)
 values(p_restaurant,p_courier,v_rest.courier_fee_from_cash,v_rest.courier_paid_failed_runs,f.failed_runs,f.cash_received_cents,p_day,f.deliveries,f.fees_cents,f.cash_to_return_cents,v_entry,auth.uid())
 returning id into v_id;
 return v_id;
end $$;

create or replace function public.undo_courier_settlement(p_restaurant uuid,p_settlement uuid) returns void
language plpgsql security definer set search_path=public as $$
declare v_courier uuid; v_entry uuid;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 select courier_id into v_courier from courier_settlements where id=p_settlement and restaurant_id=p_restaurant;
 if not found then raise exception 'INVALID_INPUT'; end if;
 perform 1 from couriers where id=v_courier and restaurant_id=p_restaurant for update; -- same lock as settle
 select finance_entry_id into v_entry from courier_settlements where id=p_settlement and restaurant_id=p_restaurant for update;
 if not found then raise exception 'INVALID_INPUT'; end if;
 delete from courier_settlements where id=p_settlement;
 if v_entry is not null then delete from finance_entries where id=v_entry and restaurant_id=p_restaurant; end if;
end $$;

create or replace function public.purge_courier_locations() returns integer
language plpgsql security definer set search_path=public as $$
declare n integer;
begin
 delete from courier_locations where received_at<now()-interval '30 days';
 get diagnostics n=row_count;
 return n;
end $$;

do $$ declare f text; begin
 foreach f in array array['couriers_live(uuid)','courier_day_summary(uuid,date)','settle_courier_day(uuid,uuid,date)','undo_courier_settlement(uuid,uuid)'] loop
  execute format('revoke all on function public.%s from public, anon', f);
  execute format('grant execute on function public.%s to authenticated', f);
 end loop;
 revoke all on function public.purge_courier_locations() from public, anon, authenticated;
 grant execute on function public.purge_courier_locations() to service_role;
end $$;
