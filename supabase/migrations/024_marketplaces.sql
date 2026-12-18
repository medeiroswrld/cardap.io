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
  add column cancel_request jsonb,
  add column external_created_at timestamptz; -- placement time on the platform (deadlines count from it)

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

-- ---------------------------------------------------------------------------
-- Board transitions. Same rules as 023 for channel = 'propria'; platform orders
-- (channel <> 'propria') are accepted without an estimate, may go pronto -> entregue
-- when the platform collects them (external_logistics), and every successful
-- transition enqueues the matching outbound action in the same transaction.
-- ---------------------------------------------------------------------------
create or replace function public.apply_order_transition(p_restaurant uuid,p_order uuid,p_expected text,p_status text,p_reason text,p_estimate integer,p_actor uuid,p_courier uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare existing orders; with_reason boolean; v_run delivery_runs; sibling record; pre_run uuid; platform boolean; v_action text;
begin
 -- Fixed lock order (run, then its orders by id, then the order) so concurrent calls on orders of one run cannot deadlock.
 select run_id into pre_run from orders where id=p_order and restaurant_id=p_restaurant;
 if pre_run is not null then
  perform 1 from delivery_runs where id=pre_run and restaurant_id=p_restaurant for update;
  perform 1 from orders where run_id=pre_run and restaurant_id=p_restaurant order by id for update;
 end if;
 select * into existing from orders where id=p_order and restaurant_id=p_restaurant for update;
 if not found or existing.status<>p_expected or existing.run_id is distinct from pre_run then raise exception 'STALE_ORDER'; end if;
 platform:=existing.channel<>'propria';
 with_reason:=length(trim(coalesce(p_reason,'')))>=3;
 if not (
  (existing.status='aguardando_pagamento' and p_status='recebido')
  or (existing.status='aguardando_aceite' and p_status='recebido' and (p_estimate is not null or platform))
  or (existing.status='aguardando_aceite' and p_status='recusado' and with_reason)
  or (existing.status='recebido' and p_status='em_preparo')
  or (existing.status='em_preparo' and p_status='pronto')
  or (existing.status='pronto' and p_status='entregue' and (existing.fulfillment<>'entrega' or (platform and existing.external_logistics is true)))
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

 -- Outbound platform action (cancel/refuse go through the platform first, outside this function).
 if platform then
  v_action:=case
   when p_status='recebido' then 'confirm'
   when p_status='em_preparo' then 'start_preparation'
   when p_status='pronto' and existing.status='em_preparo' and (existing.fulfillment='retirada' or existing.external_logistics is true) then 'ready'
   when p_status='saiu_para_entrega' and existing.external_logistics is not true then 'dispatch'
  end;
  if v_action is not null then
   insert into marketplace_outbox(restaurant_id,order_id,channel,action) values(p_restaurant,p_order,existing.channel,v_action);
  end if;
 end if;

 -- Run bookkeeping
 if p_status='saiu_para_entrega' and existing.run_id is not null then
  update orders set out_at=now() where id=p_order;
  select * into v_run from delivery_runs where id=existing.run_id and restaurant_id=p_restaurant for update;
  if found and v_run.status='atribuida' then
   update delivery_runs set status='em_rota',started_at=now() where id=v_run.id;
   for sibling in select id,channel,external_logistics from orders where run_id=v_run.id and restaurant_id=p_restaurant and status='pronto' and id<>p_order order by id loop
    update orders set status='saiu_para_entrega',out_at=now() where id=sibling.id;
    insert into order_status_events(restaurant_id,order_id,status,actor_id,actor_courier_id) values(p_restaurant,sibling.id,'saiu_para_entrega',p_actor,p_courier);
    if sibling.channel<>'propria' and sibling.external_logistics is not true then
     insert into marketplace_outbox(restaurant_id,order_id,channel,action) values(p_restaurant,sibling.id,sibling.channel,'dispatch');
    end if;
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

-- ---------------------------------------------------------------------------
-- Platform orders (service_role only). p_order is the normalized PlatformOrder JSON
-- (src/lib/marketplaces/types.ts); values are trusted to fit the column checks.
-- ---------------------------------------------------------------------------
create or replace function public.create_platform_order(p_channel text,p_store text,p_order jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare v_ext text:=p_order->>'externalId'; v_id uuid; v_rest restaurants; v_status text; v_fulfillment text; v_method text;
 v_addr jsonb:=p_order->'address'; item jsonb;
begin
 if p_channel is null or p_channel not in ('ifood','99food') or length(trim(coalesce(v_ext,'')))=0
  or jsonb_typeof(p_order->'items')<>'array' or jsonb_array_length(p_order->'items')=0 then raise exception 'INVALID_INPUT'; end if;
 select id into v_id from orders where channel=p_channel and external_id=v_ext;
 if found then return jsonb_build_object('id',v_id,'created',false); end if;

 select r.* into v_rest from marketplace_links l join restaurants r on r.id=l.restaurant_id
  where l.channel=p_channel and l.external_store_id=p_store and l.status<>'desvinculado';
 if not found then raise exception 'STORE_NOT_LINKED'; end if;

 v_status:=case when v_rest.auto_accept_orders then 'recebido' else 'aguardando_aceite' end;
 v_fulfillment:=case when p_order->>'fulfillment'='entrega' then 'entrega' else 'retirada' end;
 v_method:=p_order#>>'{payment,method}';
 insert into orders(restaurant_id,customer_name,customer_phone,total_cents,status,idempotency_key,payload_hash,
  fulfillment,delivery_fee_cents,payment_method,change_for_cents,discount_cents,
  channel,external_id,external_display_id,external_logistics,scheduled_for,external_payload,external_store_id,external_created_at)
 values(v_rest.id,coalesce(p_order#>>'{customer,name}',''),coalesce(p_order#>>'{customer,phone}',''),(p_order->>'totalCents')::integer,
  v_status,gen_random_uuid(),md5(p_order::text),
  v_fulfillment,case when v_fulfillment='entrega' then coalesce((p_order->>'deliveryFeeCents')::integer,0) else 0 end,
  v_method,case when v_method='dinheiro' then (p_order#>>'{payment,changeForCents}')::integer end,coalesce((p_order->>'discountCents')::integer,0),
  p_channel,v_ext,p_order->>'displayId',coalesce((p_order->>'externalLogistics')::boolean,false),
  (p_order->>'scheduledFor')::timestamptz,p_order->'raw',p_store,
  least(coalesce((p_order->>'createdAt')::timestamptz,now()),now()))
 on conflict (channel,external_id) where external_id is not null do nothing
 returning id into v_id;
 if v_id is null then
  -- A concurrent call created it first.
  select id into v_id from orders where channel=p_channel and external_id=v_ext;
  return jsonb_build_object('id',v_id,'created',false);
 end if;

 if jsonb_typeof(v_addr)='object' then
  insert into order_addresses(order_id,restaurant_id,zone_id,zone_name,street,number,complement,reference)
  values(v_id,v_rest.id,null,coalesce(nullif(trim(coalesce(v_addr->>'neighborhood','')),''),'—'),
   v_addr->>'street',v_addr->>'number',coalesce(v_addr->>'complement',''),coalesce(v_addr->>'reference',''));
 end if;
 for item in select value from jsonb_array_elements(p_order->'items') loop
  insert into order_items(restaurant_id,order_id,product_id,product_name,unit_price_cents,quantity,external_code,details)
  values(v_rest.id,v_id,null,item->>'name',(item->>'unitPriceCents')::integer,(item->>'quantity')::integer,
   item->>'externalCode',coalesce(item->>'details',''));
 end loop;
 insert into order_status_events(restaurant_id,order_id,status,actor_kind) values(v_rest.id,v_id,v_status,'plataforma');
 if v_status='recebido' then
  insert into marketplace_outbox(restaurant_id,order_id,channel,action) values(v_rest.id,v_id,p_channel,'confirm');
 end if;
 return jsonb_build_object('id',v_id,'created',true);
end $$;

-- Status changes decided by the platform. Never enqueues outbox rows.
-- Lock order: run, then the run's orders by id, then the order.
create or replace function public.apply_platform_event(p_channel text,p_external_id text,p_kind text,p_reason text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare existing orders; v_id uuid; pre_run uuid; v_run delivery_runs; v_target text; tries integer:=0;
 v_rank constant text[]:=array['aguardando_aceite','recebido','em_preparo','pronto','saiu_para_entrega','entregue'];
 v_open boolean; v_reason text;
begin
 if p_channel is null or p_channel not in ('ifood','99food') or p_kind is null
  or p_kind not in ('confirmed','preparing','ready','dispatched','concluded','cancelled','cancel_requested','cancel_request_closed') then
  raise exception 'INVALID_INPUT';
 end if;
 loop
  tries:=tries+1;
  select id,run_id into v_id,pre_run from orders where channel=p_channel and external_id=p_external_id;
  if v_id is null then raise exception 'NOT_FOUND'; end if;
  if pre_run is not null then
   perform 1 from delivery_runs where id=pre_run for update;
   perform 1 from orders where run_id=pre_run order by id for update;
  end if;
  select * into existing from orders where id=v_id for update;
  exit when existing.run_id is not distinct from pre_run;
  -- The order joined or left a run meanwhile: retry with the new run.
  if tries>=3 then raise exception 'STALE_ORDER'; end if;
 end loop;

 v_open:=existing.status in ('aguardando_pagamento','aguardando_aceite','recebido','em_preparo','pronto','saiu_para_entrega');
 if not v_open then
  return jsonb_build_object('id',existing.id,'applied',false,'status',existing.status);
 end if;

 if p_kind='cancel_requested' then
  update orders set cancel_request=jsonb_build_object('reason',p_reason,'expires_at',coalesce(p_payload->>'expires_at',p_payload->>'expiresAt'))
  where id=existing.id;
  return jsonb_build_object('id',existing.id,'applied',true,'status',existing.status);
 elsif p_kind='cancel_request_closed' then
  if existing.cancel_request is null then
   return jsonb_build_object('id',existing.id,'applied',false,'status',existing.status);
  end if;
  update orders set cancel_request=null where id=existing.id;
  return jsonb_build_object('id',existing.id,'applied',true,'status',existing.status);
 end if;

 v_target:=case p_kind when 'confirmed' then 'recebido' when 'preparing' then 'em_preparo' when 'ready' then 'pronto'
  when 'dispatched' then 'saiu_para_entrega' when 'concluded' then 'entregue' when 'cancelled' then 'cancelado' end;
 -- Forward-only for progress events; runs of our own couriers are driven by the board and the courier app.
 if v_target not in ('cancelado','entregue') and (
   coalesce(array_position(v_rank,v_target),0)<=coalesce(array_position(v_rank,existing.status),0)
   or (v_target='saiu_para_entrega' and (existing.fulfillment<>'entrega' or existing.run_id is not null))) then
  return jsonb_build_object('id',existing.id,'applied',false,'status',existing.status);
 end if;

 v_reason:=case when v_target='cancelado' then coalesce(nullif(trim(coalesce(p_reason,'')),''),'Cancelado pela plataforma') end;
 update orders set status=v_target,cancellation_reason=v_reason,
  cancel_request=case when v_target in ('cancelado','entregue') then null else cancel_request end
 where id=existing.id;
 insert into order_status_events(restaurant_id,order_id,status,reason,actor_kind)
 values(existing.restaurant_id,existing.id,v_target,v_reason,'plataforma');

 if v_target='entregue' then
  update orders set delivered_at=now() where id=existing.id;
  -- Not yet out with our courier: the courier did not take it, so no fee.
  if existing.run_id is not null and existing.status<>'saiu_para_entrega' then
   update orders set run_id=null,courier_fee_cents=null where id=existing.id;
  end if;
 elsif v_target='cancelado' and existing.run_id is not null then
  -- Like "Voltar para a loja": leaves the run, no courier fee.
  update orders set run_id=null,courier_fee_cents=null,out_at=null,delivery_issue=null where id=existing.id;
 end if;

 -- Close the run when nothing is left to dispatch or deliver.
 if existing.run_id is not null then
  select * into v_run from delivery_runs where id=existing.run_id for update;
  if found and v_run.status in ('atribuida','em_rota')
   and not exists(select 1 from orders where run_id=v_run.id and status in ('pronto','saiu_para_entrega')) then
   update delivery_runs set status=case when started_at is null then 'cancelada' else 'concluida' end,finished_at=now() where id=v_run.id;
   update couriers set last_lat=null,last_lng=null,last_accuracy_m=null,last_seen_at=null where id=v_run.courier_id and restaurant_id=v_run.restaurant_id;
  end if;
 end if;
 return jsonb_build_object('id',existing.id,'applied',true,'status',v_target);
end $$;

do $$ declare f text; begin
 foreach f in array array['create_platform_order(text,text,jsonb)','apply_platform_event(text,text,text,text,jsonb)'] loop
  execute format('revoke all on function public.%s from public, anon, authenticated', f);
  execute format('grant execute on function public.%s to service_role', f);
 end loop;
end $$;
