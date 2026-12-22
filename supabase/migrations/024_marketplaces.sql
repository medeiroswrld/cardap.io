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
-- The claim's per-order ordering check (older open row of the same order).
create index marketplace_outbox_order on public.marketplace_outbox(order_id,created_at) where done_at is null;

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
 if platform and p_status in ('cancelado','recusado') then
  -- The order is closed: queued actions for it are moot (failed rows would keep retrying).
  update marketplace_outbox set done_at=now() where order_id=p_order and restaurant_id=p_restaurant and done_at is null;
  update orders set sync_error=null where id=p_order;
 elsif platform then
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

-- Staff transitions (body as in 023). A platform order is cancelled or refused only after the
-- platform accepts it, by the server through apply_platform_event; never by a member directly.
create or replace function public.advance_order(p_restaurant uuid,p_order uuid,p_expected text,p_status text,p_reason text default null,p_estimate integer default null) returns jsonb
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 if p_status in ('cancelado','recusado')
  and exists(select 1 from orders where id=p_order and restaurant_id=p_restaurant and channel<>'propria') then
  raise exception 'PLATFORM_ORDER_ACTION';
 end if;
 return public.apply_order_transition(p_restaurant,p_order,p_expected,p_status,p_reason,p_estimate,auth.uid(),null);
end $$;
revoke all on function public.advance_order(uuid,uuid,text,text,text,integer) from public,anon;
grant execute on function public.advance_order(uuid,uuid,text,text,text,integer) to authenticated;

-- ---------------------------------------------------------------------------
-- Platform orders (service_role only). p_order is the normalized PlatformOrder JSON
-- (src/lib/marketplaces/types.ts); values are trusted to fit the column checks.
-- The store comes from the event (p_store) or, when the event carried none, from the order
-- itself (p_order.storeId); both present and different is refused.
-- Privacy: only the platform order type is kept from the raw payload (external_payload =
-- {"orderType": ...}); the customer's data lives in the order columns like any own order.
-- ---------------------------------------------------------------------------
create or replace function public.create_platform_order(p_channel text,p_store text,p_order jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare v_ext text:=p_order->>'externalId'; v_id uuid; v_rest restaurants; v_status text; v_fulfillment text; v_method text;
 v_addr jsonb:=p_order->'address'; item jsonb;
 v_event_store text:=nullif(trim(coalesce(p_store,'')),''); v_order_store text:=nullif(trim(coalesce(p_order->>'storeId','')),'');
 v_store text;
begin
 if p_channel is null or p_channel not in ('ifood','99food') or length(trim(coalesce(v_ext,'')))=0
  or jsonb_typeof(p_order->'items')<>'array' or jsonb_array_length(p_order->'items')=0 then raise exception 'INVALID_INPUT'; end if;
 if v_event_store is not null and v_order_store is not null and v_event_store<>v_order_store then raise exception 'INVALID_INPUT'; end if;
 v_store:=coalesce(v_event_store,v_order_store);
 select id into v_id from orders where channel=p_channel and external_id=v_ext;
 if found then return jsonb_build_object('id',v_id,'created',false); end if;

 select r.* into v_rest from marketplace_links l join restaurants r on r.id=l.restaurant_id
  where l.channel=p_channel and l.external_store_id=v_store and l.status<>'desvinculado';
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
  (p_order->>'scheduledFor')::timestamptz,
  case when nullif(trim(coalesce(p_order->>'originalType','')),'') is not null
   then jsonb_build_object('orderType',left(p_order->>'originalType',40)) end,v_store,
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
--
-- Cancellation requests live in orders.cancel_request:
--   {reason, expires_at, dispute_id, accept_reason}       the customer asked the platform to cancel
--                                                         (iFood HANDSHAKE_DISPUTE; the board answers
--                                                         with accept/reject before expires_at);
--   {kind:'merchant', reason, requested_at, actor_id}     the restaurant asked (kind
--                                                         'merchant_cancel_requested', set by the board
--                                                         route after the platform answered 2xx): the
--                                                         order stays open, "Cancelamento solicitado";
--   {kind:'merchant_refused', reason, platform_reason, at, early}
--                                                         the platform refused that request.
-- The platform's 'cancelled' then applies cancelado (keeping the staff reason and actor of a
-- merchant request); 'cancel_request_closed' (iFood CARF) while a merchant request is pending
-- means the platform refused it. Nothing here ever cancels without the platform saying so: a
-- request with no answer stays pending; after 15 minutes the board shows it as stale and staff
-- decide (marketplace_keep_order, or "Foi cancelado" = 'cancelled' with their p_actor).
-- Race: the platform's refusal (webhook) can commit before the board route records our request.
-- So a CARF that finds no request at all is recorded (hidden) as merchant_refused with early=true, and a
-- merchant_cancel_requested landing on an early refusal under 5 minutes old ends refused (the
-- flag is consumed), not pending. A refusal seen with the request pending is not early, so a
-- staff retry after it goes pending as usual.
-- iFood docs (checked 2026-12-22): CARF (CANCELLATION_REQUEST_FAILED) answers the restaurant's own
-- requestCancellation. The adapter does not map CAR at all; a customer's request comes as a
-- HANDSHAKE_DISPUTE ('cancel_requested', ignored while a merchant request is pending) and is
-- closed by HANDSHAKE_SETTLEMENT ('cancel_request_settled': clears only a customer request; an
-- accepted one is then followed by the platform's 'cancelled').
-- p_actor: the staff member behind a board action (audit trail); null for platform events.
create or replace function public.apply_platform_event(p_channel text,p_external_id text,p_kind text,p_reason text,p_payload jsonb,p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path=public as $$
declare existing orders; v_id uuid; pre_run uuid; v_run delivery_runs; v_target text; tries integer:=0;
 v_rank constant text[]:=array['aguardando_aceite','recebido','em_preparo','pronto','saiu_para_entrega','entregue'];
 v_open boolean; v_reason text; v_req_kind text; v_actor uuid;
begin
 if p_channel is null or p_channel not in ('ifood','99food') or p_kind is null
  or p_kind not in ('confirmed','preparing','ready','dispatched','concluded','cancelled','cancel_requested','cancel_request_closed','cancel_request_settled','merchant_cancel_requested') then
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
 v_req_kind:=existing.cancel_request->>'kind';

 if p_kind='merchant_cancel_requested' then
  if v_req_kind='merchant_refused' and (existing.cancel_request->>'early')::boolean is true
   and marketplace_ts(existing.cancel_request->>'at')>now()-interval '5 minutes' then
   -- The platform's refusal of this very request arrived first (see the race note above).
   update orders set cancel_request=existing.cancel_request
     ||jsonb_build_object('early',false,'reason',coalesce(nullif(trim(coalesce(p_reason,'')),''),existing.cancel_request->>'reason'))
   where id=existing.id;
   return jsonb_build_object('id',existing.id,'applied',false,'status',existing.status,'refused',true);
  end if;
  update orders set cancel_request=jsonb_build_object('kind','merchant',
    'reason',coalesce(nullif(trim(coalesce(p_reason,'')),''),'Cancelado pela loja'),'requested_at',now(),'actor_id',p_actor)
  where id=existing.id;
  return jsonb_build_object('id',existing.id,'applied',true,'status',existing.status);
 elsif p_kind='cancel_requested' then
  -- Our own pending request: CAR may be its echo (see the assumption above).
  if v_req_kind='merchant' then
   return jsonb_build_object('id',existing.id,'applied',false,'status',existing.status);
  end if;
  update orders set cancel_request=jsonb_build_object('reason',p_reason,'expires_at',coalesce(p_payload->>'expires_at',p_payload->>'expiresAt'))
    ||case when nullif(p_payload->>'disputeId','') is not null
      then jsonb_build_object('dispute_id',p_payload->>'disputeId','accept_reason',nullif(p_payload->>'acceptReason',''))
      else '{}'::jsonb end
  where id=existing.id;
  return jsonb_build_object('id',existing.id,'applied',true,'status',existing.status);
 elsif p_kind='cancel_request_settled' then
  -- The customer's dispute was answered, expired or settled: only that request is closed.
  if existing.cancel_request is null or v_req_kind is not null then
   return jsonb_build_object('id',existing.id,'applied',false,'status',existing.status);
  end if;
  update orders set cancel_request=null where id=existing.id;
  return jsonb_build_object('id',existing.id,'applied',true,'status',existing.status);
 elsif p_kind='cancel_request_closed' then
  if v_req_kind='merchant' then
   -- The platform refused the restaurant's cancellation: the order goes on; the board alerts.
   update orders set cancel_request=jsonb_build_object('kind','merchant_refused','reason',existing.cancel_request->>'reason',
     'platform_reason',nullif(trim(coalesce(p_reason,'')),''),'at',now(),'early',false)
   where id=existing.id;
   return jsonb_build_object('id',existing.id,'applied',true,'status',existing.status);
  end if;
  if existing.cancel_request is null then
   -- No request at all: possibly our own, not yet recorded (race note above). Kept as an early
   -- refusal, which the board does not show (it may also be a late echo of a closed customer
   -- request); it only becomes visible if our request lands on it.
   update orders set cancel_request=jsonb_build_object('kind','merchant_refused','reason',null,
     'platform_reason',nullif(trim(coalesce(p_reason,'')),''),'at',now(),'early',true)
   where id=existing.id;
   return jsonb_build_object('id',existing.id,'applied',false,'status',existing.status);
  end if;
  if v_req_kind is not null then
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

 -- A cancellation the restaurant asked for keeps its reason and the staff member behind it.
 v_actor:=p_actor;
 if v_target='cancelado' and v_req_kind='merchant' then
  v_actor:=coalesce(v_actor,(select u.id from auth.users u where u.id::text=existing.cancel_request->>'actor_id'));
 end if;
 v_reason:=case when v_target='cancelado' then coalesce(nullif(trim(coalesce(p_reason,'')),''),
   case when v_req_kind='merchant' then nullif(trim(coalesce(existing.cancel_request->>'reason','')),'') end,'Cancelado pela plataforma') end;
 update orders set status=v_target,cancellation_reason=v_reason,
  cancel_request=case when v_target in ('cancelado','entregue') then null else cancel_request end,
  sync_error=case when v_target in ('cancelado','entregue') then null else sync_error end
 where id=existing.id;
 -- The platform closed the order: queued actions for it are moot.
 if v_target in ('cancelado','entregue') then
  update marketplace_outbox set done_at=now() where order_id=existing.id and restaurant_id=existing.restaurant_id and done_at is null;
 end if;
 insert into order_status_events(restaurant_id,order_id,status,reason,actor_kind,actor_id)
 values(existing.restaurant_id,existing.id,v_target,v_reason,case when v_actor is not null then 'equipe' else 'plataforma' end,v_actor);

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

-- Board, staff of the order's restaurant: "Seguir com o pedido" on a restaurant cancellation the
-- platform never answered (or "Entendi" on a refusal notice). Clears the request and leaves the
-- order as it is; clearing a pending request is recorded in order_status_events (same status,
-- staff actor, reason), the audit trail. Platform orders only.
create or replace function public.marketplace_keep_order(p_restaurant uuid,p_order uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare existing orders; v_kind text;
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 select * into existing from orders where id=p_order and restaurant_id=p_restaurant for update;
 if not found or existing.channel='propria' then raise exception 'NOT_FOUND'; end if;
 v_kind:=existing.cancel_request->>'kind';
 if v_kind is null or v_kind not in ('merchant','merchant_refused') then raise exception 'STALE_ORDER'; end if;
 update orders set cancel_request=null where id=p_order;
 if v_kind='merchant' then
  insert into order_status_events(restaurant_id,order_id,status,actor_id,actor_kind,reason)
  values(p_restaurant,p_order,existing.status,auth.uid(),'equipe','Cancelamento sem resposta da plataforma: pedido segue');
 end if;
 return jsonb_build_object('id',p_order,'status',existing.status,'cleared',v_kind);
end $$;
revoke all on function public.marketplace_keep_order(uuid,uuid) from public, anon;
grant execute on function public.marketplace_keep_order(uuid,uuid) to authenticated;

do $$ declare f text; begin
 foreach f in array array['create_platform_order(text,text,jsonb)','apply_platform_event(text,text,text,text,jsonb,uuid)'] loop
  execute format('revoke all on function public.%s from public, anon, authenticated', f);
  execute format('grant execute on function public.%s to service_role', f);
 end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Store links and settings (owner RPCs). Linking and the 99 fee need the
-- Profissional plan; unlinking never does, so a restaurant whose plan dropped
-- can still stop receiving platform orders.
-- ---------------------------------------------------------------------------
create or replace function public.link_marketplace(p_restaurant uuid,p_channel text,p_store text) returns void
language plpgsql security definer set search_path=public as $$
declare v_store text:=trim(coalesce(p_store,'')); v_other marketplace_links;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if restaurant_plan(p_restaurant)<>'profissional' then raise exception 'PLAN_REQUIRED'; end if;
 if p_channel is null or p_channel not in ('ifood','99food') or length(v_store)=0 or length(v_store)>100 then
  raise exception 'INVALID_INPUT';
 end if;
 select * into v_other from marketplace_links where channel=p_channel and external_store_id=v_store and restaurant_id<>p_restaurant for update;
 if found then
  if v_other.status<>'desvinculado' then raise exception 'STORE_IN_USE'; end if;
  -- Released by its former restaurant: its orders keep the store id, the stale link goes.
  delete from marketplace_links where id=v_other.id;
 end if;
 insert into marketplace_links(restaurant_id,channel,external_store_id) values(p_restaurant,p_channel,v_store)
 on conflict (restaurant_id,channel) do update set
  last_event_at=case when marketplace_links.external_store_id=excluded.external_store_id then marketplace_links.last_event_at end,
  external_store_id=excluded.external_store_id,status='ativo',linked_at=now(),last_error=null;
exception when unique_violation then raise exception 'STORE_IN_USE';
end $$;

create or replace function public.unlink_marketplace(p_restaurant uuid,p_channel text) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 update marketplace_links set status='desvinculado',reconciling_until=null where restaurant_id=p_restaurant and channel=p_channel;
 if not found then raise exception 'NOT_FOUND'; end if;
end $$;

create or replace function public.set_food99_fee(p_restaurant uuid,p_percent numeric) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if restaurant_plan(p_restaurant)<>'profissional' then raise exception 'PLAN_REQUIRED'; end if;
 if p_percent<0 or p_percent>60 then raise exception 'INVALID_INPUT'; end if;
 update restaurants set food99_fee_percent=p_percent where id=p_restaurant;
end $$;

-- Lenient timestamp parse for platform payload fields (null when absent or malformed).
create or replace function public.marketplace_ts(p text) returns timestamptz
language plpgsql stable set search_path=public as $$
begin
 return p::timestamptz;
exception when others then return null;
end $$;

-- Links of a restaurant for the settings card and the board. pending_orders: stored 'placed'
-- events (payload.externalOrderId) with no order yet, placed or received over a minute ago.
-- failed_orders: 'placed' events of the last 24 hours the platform refused to hand over (the
-- event carries the error), still without an order.
create or replace function public.marketplace_status(p_restaurant uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 return coalesce((select jsonb_agg(jsonb_build_object('channel',l.channel,'external_store_id',l.external_store_id,'status',l.status,
   'last_event_at',l.last_event_at,'last_error',l.last_error,
   'pending_orders',(select count(*) from marketplace_events e
     where l.status<>'desvinculado' and e.channel=l.channel and e.kind='placed' and e.processed_at is null
      and (e.restaurant_id=l.restaurant_id or (e.restaurant_id is null and e.external_store_id=l.external_store_id))
      and least(e.received_at,coalesce(marketplace_ts(e.payload->>'at'),e.received_at))<=now()-interval '1 minute'
      and not exists(select 1 from orders o where o.channel=e.channel and o.external_id=e.payload->>'externalOrderId'))::int,
   'failed_orders',(select count(*) from marketplace_events e
     where l.status<>'desvinculado' and e.channel=l.channel and e.kind='placed' and e.processed_at is not null and e.error is not null
      and (e.restaurant_id=l.restaurant_id or (e.restaurant_id is null and e.external_store_id=l.external_store_id))
      and e.received_at>now()-interval '24 hours'
      and not exists(select 1 from orders o where o.channel=e.channel and o.external_id=e.payload->>'externalOrderId'))::int)
  order by l.channel) from marketplace_links l where l.restaurant_id=p_restaurant),'[]'::jsonb);
end $$;

do $$ declare f text; begin
 foreach f in array array['link_marketplace(uuid,text,text)','unlink_marketplace(uuid,text)','set_food99_fee(uuid,numeric)','marketplace_status(uuid)'] loop
  execute format('revoke all on function public.%s from public, anon', f);
  execute format('grant execute on function public.%s to authenticated', f);
 end loop;
end $$;
revoke all on function public.marketplace_ts(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Operations helpers for the reconcile job (service_role only).
-- ---------------------------------------------------------------------------

-- Platform orders nobody accepted or refused within 6 minutes of being placed on the platform
-- (a refusal still waiting for the platform's answer is not accepted). p_restaurant limits the
-- list to one restaurant (its open board triggers this too).
create or replace function public.marketplace_due_auto_accept(p_limit integer,p_restaurant uuid default null) returns setof uuid
language sql stable security definer set search_path=public as $$
 select id from orders
 where channel<>'propria' and status='aguardando_aceite' and coalesce(external_created_at,created_at)<=now()-interval '6 minutes'
  and (p_restaurant is null or restaurant_id=p_restaurant)
  and (cancel_request is null or cancel_request->>'kind' is distinct from 'merchant')
 order by coalesce(external_created_at,created_at),id
 limit greatest(coalesce(p_limit,20),0)
$$;

-- Accepts one due platform order (the due list above is a plain select and may race with the
-- board): locks the order and does nothing unless it is still waiting and 6 minutes old.
-- An order waiting for acceptance is never in a run, so locking only the order keeps the lock order.
create or replace function public.platform_auto_accept(p_order uuid) returns boolean
language plpgsql security definer set search_path=public as $$
declare existing orders;
begin
 select * into existing from orders where id=p_order for update;
 if not found or existing.channel='propria' or existing.status<>'aguardando_aceite'
  or coalesce(existing.external_created_at,existing.created_at)>now()-interval '6 minutes'
  or existing.cancel_request->>'kind' is not distinct from 'merchant' then
  return false;
 end if;
 update orders set status='recebido',auto_accepted=true where id=p_order;
 insert into order_status_events(restaurant_id,order_id,status,reason,actor_kind)
 values(existing.restaurant_id,p_order,'recebido','Aceito automaticamente','plataforma');
 insert into marketplace_outbox(restaurant_id,order_id,channel,action) values(existing.restaurant_id,p_order,existing.channel,'confirm');
 return true;
end $$;

-- At most one reconcile per restaurant every 5 minutes, guarded by a 2-minute lease.
create or replace function public.marketplace_claim_reconcile(p_restaurant uuid) returns boolean
language plpgsql security definer set search_path=public as $$
declare v_ok boolean;
begin
 -- Cheap pre-check without locks (every board poll calls this): nothing active and due, no claim.
 if not exists(select 1 from marketplace_links where restaurant_id=p_restaurant and status<>'desvinculado'
   and (last_reconciled_at is null or last_reconciled_at<=now()-interval '5 minutes')) then
  return false;
 end if;
 perform 1 from marketplace_links where restaurant_id=p_restaurant and status<>'desvinculado' order by id for update;
 if not found then return false; end if;
 select bool_and(reconciling_until is null or reconciling_until<=now())
   and coalesce(max(last_reconciled_at)<=now()-interval '5 minutes',true)
  into v_ok from marketplace_links where restaurant_id=p_restaurant and status<>'desvinculado';
 if not v_ok then return false; end if;
 update marketplace_links set reconciling_until=now()+interval '2 minutes' where restaurant_id=p_restaurant and status<>'desvinculado';
 return true;
end $$;

create or replace function public.marketplace_finish_reconcile(p_restaurant uuid,p_error text) returns void
language plpgsql security definer set search_path=public as $$
begin
 update marketplace_links set last_reconciled_at=now(),reconciling_until=null,last_error=left(p_error,500),
  status=case when p_error is null then 'ativo' else 'erro' end
 where restaurant_id=p_restaurant and status<>'desvinculado';
end $$;

-- Due outbound actions; each claim pushes the next attempt out (1, 2, 4 ... 60 minutes).
-- The exponent is capped so a long-failing row never overflows power(). p_order limits the
-- claim to one order (the board sends right after its own transition or a retry), p_restaurant
-- to one restaurant. Actions of one order go out in order: a row waits while an older row of
-- the same order is still open and retrying (a given-up row no longer holds the later ones back,
-- or one refused call would freeze the order's sync for good).
create or replace function public.marketplace_claim_outbox(p_limit integer,p_order uuid default null,p_restaurant uuid default null) returns setof public.marketplace_outbox
language sql security definer set search_path=public as $$
 update marketplace_outbox m set attempts=m.attempts+1,
  next_attempt_at=now()+least(power(2,least(m.attempts,6)),60)*interval '1 minute'
 where m.id in (select x.id from marketplace_outbox x where x.done_at is null and x.next_attempt_at<=now()
   and (p_order is null or x.order_id=p_order)
   and (p_restaurant is null or x.restaurant_id=p_restaurant)
   and not exists(select 1 from marketplace_outbox o where o.order_id=x.order_id and o.restaurant_id=x.restaurant_id
     and o.done_at is null and o.next_attempt_at<>'infinity'::timestamptz and o.created_at<x.created_at)
   order by x.next_attempt_at,x.created_at limit greatest(coalesce(p_limit,20),0) for update skip locked)
 returning m.*
$$;

-- Board "Tentar de novo": the order's open rows (failed or given up) are due now with a fresh
-- attempt count. last_error and the order's sync_error stay until a send succeeds.
create or replace function public.marketplace_retry_outbox(p_restaurant uuid,p_order uuid) returns integer
language plpgsql security definer set search_path=public as $$
declare n integer;
begin
 update marketplace_outbox set next_attempt_at=now(),attempts=0
 where restaurant_id=p_restaurant and order_id=p_order and done_at is null;
 get diagnostics n=row_count;
 return n;
end $$;

-- p_error null = sent. The order shows the error until every failed action of it is sent.
-- After 20 failed attempts (3 when the platform rejected the call, p_rejected) the row stops
-- retrying (next_attempt_at = infinity) but stays open, so the order keeps its sync_error for the board.
create or replace function public.marketplace_outbox_done(p_id uuid,p_error text,p_rejected boolean default false) returns void
language plpgsql security definer set search_path=public as $$
declare v marketplace_outbox; v_order uuid; v_rest uuid;
begin
 -- The order first, then its outbox row: the same lock order as the cancel paths
 -- (apply_order_transition / apply_platform_event lock the order, then close its rows).
 select order_id,restaurant_id into v_order,v_rest from marketplace_outbox where id=p_id;
 if not found then return; end if;
 perform 1 from orders where id=v_order and restaurant_id=v_rest for update;
 update marketplace_outbox set done_at=case when p_error is null then now() end,last_error=left(p_error,500),
  next_attempt_at=case when p_error is not null and attempts>=case when p_rejected then 3 else 20 end
   then 'infinity'::timestamptz else next_attempt_at end
 where id=p_id and done_at is null returning * into v;
 if not found then return; end if;
 update orders set sync_error=case when p_error is not null then left(p_error,500) else
   (select last_error from marketplace_outbox where order_id=v.order_id and restaurant_id=v.restaurant_id
     and done_at is null and last_error is not null order by created_at desc limit 1) end
 where id=v.order_id and restaurant_id=v.restaurant_id;
end $$;

create or replace function public.purge_marketplace_events() returns integer
language plpgsql security definer set search_path=public as $$
declare n integer;
begin
 delete from marketplace_events where received_at<now()-interval '7 days';
 get diagnostics n=row_count;
 return n;
end $$;

do $$ declare f text; begin
 foreach f in array array['marketplace_due_auto_accept(integer,uuid)','platform_auto_accept(uuid)','marketplace_claim_reconcile(uuid)','marketplace_finish_reconcile(uuid,text)',
   'marketplace_claim_outbox(integer,uuid,uuid)','marketplace_retry_outbox(uuid,uuid)','marketplace_outbox_done(uuid,text,boolean)','purge_marketplace_events()'] loop
  execute format('revoke all on function public.%s from public, anon, authenticated', f);
  execute format('grant execute on function public.%s to service_role', f);
 end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Channel-aware reports. Bodies as in 012/017/019/020 with only the channel
-- conditions added; own-order results are unchanged. Platform orders stay out of
-- the CRM (and so of lapsed_customers, which reads crm_rows) and of the Results
-- base; finance shows them as their own 'ifood'/'99food' lines with an estimated
-- commission (99 only once food99_fee_percent is set), and origin_report keys
-- them by channel. courier_day_figures already counts only 'dinheiro' as cash.
-- Same signatures and return types; grants restated as in the original migrations.
-- ---------------------------------------------------------------------------
create or replace function public.crm_rows(p_restaurant uuid)
returns table(id uuid, name text, phone text, marketing_status text, tags text[], notes text,
  orders_count integer, spent_cents bigint, avg_ticket_cents integer,
  first_order_at timestamptz, last_order_at timestamptz, segment text)
language sql stable security invoker set search_path=public as $$
  with r as (select * from restaurants where id = p_restaurant),
  o as (
    select customer_phone as phone,
      count(*)::int as orders_count,
      sum(total_cents)::bigint as spent_cents,
      min(created_at) as first_at,
      max(created_at) as last_at,
      count(*) filter (where created_at >= now() - make_interval(days => (select crm_recurring_days from r)))::int as rec_orders,
      count(*) filter (where created_at >= now() - make_interval(days => (select crm_vip_days from r)))::int as vip_orders,
      coalesce(sum(total_cents) filter (where created_at >= now() - make_interval(days => (select crm_vip_days from r))), 0)::bigint as vip_spent
    from orders
    where restaurant_id = p_restaurant and channel = 'propria' and status not in ('recusado','cancelado') and customer_phone <> ''
    group by customer_phone
  )
  select c.id, c.name, c.phone, c.marketing_status, c.tags, c.notes,
    coalesce(o.orders_count, 0),
    coalesce(o.spent_cents, 0),
    case when coalesce(o.orders_count, 0) = 0 then 0 else round(o.spent_cents::numeric / o.orders_count)::int end,
    o.first_at, o.last_at,
    case
      when coalesce(o.orders_count, 0) = 0 then 'sem_pedidos'
      when o.last_at < now() - make_interval(days => r.crm_lapsed_days) then 'sumido'
      when o.vip_orders >= r.crm_vip_min_orders
        or (r.crm_vip_min_spent_cents > 0 and o.vip_spent >= r.crm_vip_min_spent_cents) then 'vip'
      when o.rec_orders >= r.crm_recurring_min_orders then 'recorrente'
      else 'novo'
    end
  from contacts c cross join r left join o on o.phone = c.phone
  where c.restaurant_id = p_restaurant
$$;
revoke all on function public.crm_rows(uuid) from public, anon, authenticated;

create or replace function public.crm_customer(p_restaurant uuid, p_contact uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare cust jsonb; ph text;
begin
  if not is_member(p_restaurant, true) then raise exception 'FORBIDDEN'; end if;
  select to_jsonb(b), b.phone into cust, ph from crm_rows(p_restaurant) b where b.id = p_contact;
  if cust is null then raise exception 'NOT_FOUND'; end if;
  return cust || jsonb_build_object(
    'favorites', coalesce((select jsonb_agg(jsonb_build_object('product_name', f.product_name, 'quantity', f.q) order by f.q desc, f.product_name)
      from (select i.product_name, sum(i.quantity)::int as q
            from order_items i join orders o on o.id = i.order_id and o.restaurant_id = i.restaurant_id
            where o.restaurant_id = p_restaurant and o.customer_phone = ph and o.channel = 'propria' and o.status not in ('recusado','cancelado')
            group by i.product_name order by q desc, i.product_name limit 3) f), '[]'::jsonb),
    'fulfillment_mix', (select jsonb_build_object(
        'mesa', count(*) filter (where fulfillment = 'mesa'),
        'retirada', count(*) filter (where fulfillment = 'retirada'),
        'entrega', count(*) filter (where fulfillment = 'entrega'))
      from orders where restaurant_id = p_restaurant and customer_phone = ph and channel = 'propria' and status not in ('recusado','cancelado')),
    'addresses', coalesce((select jsonb_agg(y.a order by y.at desc) from (
        select * from (
          select distinct on (lower(a.street), lower(a.number), lower(a.complement))
            jsonb_build_object('zone_name', a.zone_name, 'street', a.street, 'number', a.number,
              'complement', a.complement, 'reference', a.reference) as a, o.created_at as at
          from order_addresses a join orders o on o.id = a.order_id and o.restaurant_id = a.restaurant_id
          where o.restaurant_id = p_restaurant and o.customer_phone = ph and o.channel = 'propria'
          order by lower(a.street), lower(a.number), lower(a.complement), o.created_at desc) x
        order by x.at desc limit 3) y), '[]'::jsonb),
    'orders', coalesce((select jsonb_agg(z.j order by z.created_at desc) from (
        select jsonb_build_object('id', id, 'number', number, 'created_at', created_at, 'status', status,
          'fulfillment', fulfillment, 'total_cents', total_cents) as j, created_at
        from orders where restaurant_id = p_restaurant and customer_phone = ph and channel = 'propria'
        order by created_at desc limit 20) z), '[]'::jsonb)
  );
end $$;
revoke all on function public.crm_customer(uuid,uuid) from public, anon;
grant execute on function public.crm_customer(uuid,uuid) to authenticated;

-- Erasure (body as in 014): the customer is identified by the contact's phone, as before. Their
-- platform orders with that same phone also lose what the platform sent about them: the kept
-- payload (order type only, see create_platform_order) and the item details (options and the
-- customer's notes).
create or replace function public.crm_erase_customer(p_restaurant uuid, p_contact uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare c contacts; affected integer;
begin
  if not is_member(p_restaurant, true) then raise exception 'FORBIDDEN'; end if;
  select * into c from contacts where id = p_contact and restaurant_id = p_restaurant for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  if exists(select 1 from orders where restaurant_id = p_restaurant and customer_phone = c.phone
      and status in ('aguardando_pagamento','aguardando_aceite','recebido','em_preparo','pronto','saiu_para_entrega')) then
    raise exception 'CUSTOMER_HAS_OPEN_ORDERS';
  end if;
  delete from order_addresses a using orders o
    where a.order_id = o.id and a.restaurant_id = o.restaurant_id and o.restaurant_id = p_restaurant and o.customer_phone = c.phone;
  -- Free text written by the customer or about the cancellation can hold personal data: clear it too.
  update order_items i set note = '' from orders o
    where i.order_id = o.id and i.restaurant_id = o.restaurant_id and o.restaurant_id = p_restaurant
      and o.customer_phone = c.phone and i.note <> '';
  update order_items i set details = '' from orders o
    where i.order_id = o.id and i.restaurant_id = o.restaurant_id and o.restaurant_id = p_restaurant
      and o.customer_phone = c.phone and o.channel <> 'propria' and coalesce(i.details, '') <> '';
  update order_status_events e set reason = null from orders o
    where e.order_id = o.id and e.restaurant_id = o.restaurant_id and o.restaurant_id = p_restaurant
      and o.customer_phone = c.phone and e.reason is not null;
  update orders set customer_name = 'Cliente removido', customer_phone = '', cancellation_reason = null,
      external_payload = case when channel <> 'propria' then null else external_payload end,
      cancel_request = null
    where restaurant_id = p_restaurant and customer_phone = c.phone;
  get diagnostics affected = row_count;
  delete from marketing_consent_events where restaurant_id = p_restaurant and contact_id = c.id;
  delete from contacts where id = c.id and restaurant_id = p_restaurant;
  insert into data_erasure_events(restaurant_id, actor_id, orders_affected) values (p_restaurant, auth.uid(), affected);
  return jsonb_build_object('orders_affected', affected);
end $$;
revoke all on function public.crm_erase_customer(uuid,uuid) from public, anon;
grant execute on function public.crm_erase_customer(uuid,uuid) to authenticated;

create or replace function public.results_report(p_restaurant uuid,p_month date) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare tz text; fee numeric; month_day date; m_start timestamptz; m_end timestamptz; prev_start timestamptz; result jsonb;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if p_month is null then raise exception 'INVALID_INPUT'; end if;
 select timezone,ifood_fee_percent into tz,fee from restaurants where id=p_restaurant;
 month_day:=date_trunc('month',p_month)::date;
 m_start:=month_day::timestamp at time zone tz;
 m_end:=(month_day+interval '1 month')::timestamp at time zone tz;
 prev_start:=(month_day-interval '1 month')::timestamp at time zone tz;
 with delivered as (
   select o.* from orders o where o.restaurant_id=p_restaurant and o.channel='propria' and o.status='entregue'
 ), cur as (
   select * from delivered where created_at>=m_start and created_at<m_end
 ), prev as (
   select * from delivered where created_at>=prev_start and created_at<m_start
 ), phones as (
   select customer_phone as phone,min(created_at) as first_in_month from cur where customer_phone<>'' group by customer_phone
 ), history as (
   select p.phone,p.first_in_month,
     (select max(o.created_at) from orders o where o.restaurant_id=p_restaurant and o.customer_phone=p.phone and o.channel='propria' and o.status='entregue' and o.created_at<m_start) as last_before
   from phones p
 ), items as (
   select i.product_id,i.product_name,i.quantity,i.unit_price_cents,o.created_at
   from order_items i join cur o on o.id=i.order_id and o.restaurant_id=i.restaurant_id
 ), dishes as (
   select product_id,(array_agg(product_name order by created_at desc))[1] as name,
     sum(quantity)::bigint as quantity,sum(quantity*unit_price_cents)::bigint as revenue_cents
   from items group by product_id
 ), viewers as (
   select distinct v.product_id,v.guest_session_id from video_view_sessions v
   where v.restaurant_id=p_restaurant and v.qualified and v.created_at>=m_start and v.created_at<m_end
 ), videos as (
   select v.product_id,count(*) as qualified_views,
     count(*) filter (where exists(select 1 from cart_add_events c where c.restaurant_id=p_restaurant
       and c.product_id=v.product_id and c.guest_session_id=v.guest_session_id
       and c.created_at>=m_start and c.created_at<m_end)) as adds
   from viewers v group by v.product_id
 )
 select jsonb_build_object(
  'month',to_char(month_day,'YYYY-MM-DD'),
  'timezone',tz,
  'fee_percent',fee,
  'orders',jsonb_build_object(
    'count',(select count(*) from cur),
    'revenue_cents',(select coalesce(sum(total_cents),0) from cur),
    'average_cents',(select coalesce(round(avg(total_cents)),0) from cur),
    'by_fulfillment',jsonb_build_object(
      'mesa',(select jsonb_build_object('count',count(*),'revenue_cents',coalesce(sum(total_cents),0)) from cur where fulfillment='mesa'),
      'retirada',(select jsonb_build_object('count',count(*),'revenue_cents',coalesce(sum(total_cents),0)) from cur where fulfillment='retirada'),
      'entrega',(select jsonb_build_object('count',count(*),'revenue_cents',coalesce(sum(total_cents),0)) from cur where fulfillment='entrega'))),
  'previous',(select jsonb_build_object('count',count(*),'revenue_cents',coalesce(sum(total_cents),0)) from prev),
  'ifood',(select jsonb_build_object('base_cents',coalesce(sum(total_cents),0),
     'saved_cents',round(coalesce(sum(total_cents),0)*fee/100)) from cur where fulfillment in ('retirada','entrega')),
  'customers',(select jsonb_build_object('total',count(*),
     'new',count(*) filter (where last_before is null),
     'returning',count(*) filter (where last_before is not null),
     'reactivated',count(*) filter (where last_before is not null and first_in_month-last_before>=interval '30 days')) from history),
  'top_quantity',coalesce((select jsonb_agg(jsonb_build_object('product_id',product_id,'name',name,'quantity',quantity,'revenue_cents',revenue_cents)
     order by quantity desc,revenue_cents desc,name,product_id) from (select * from dishes order by quantity desc,revenue_cents desc,name,product_id limit 5) t),'[]'::jsonb),
  'top_revenue',coalesce((select jsonb_agg(jsonb_build_object('product_id',product_id,'name',name,'quantity',quantity,'revenue_cents',revenue_cents)
     order by revenue_cents desc,quantity desc,name,product_id) from (select * from dishes order by revenue_cents desc,quantity desc,name,product_id limit 5) t),'[]'::jsonb),
  'top_videos',coalesce((select jsonb_agg(jsonb_build_object('product_id',t.product_id,'name',coalesce(p.name,'Produto removido'),
     'adds',t.adds,'qualified_views',t.qualified_views) order by t.adds desc,t.qualified_views desc,p.name,t.product_id)
     from (select * from videos order by adds desc,qualified_views desc,product_id limit 5) t
     left join products p on p.id=t.product_id and p.restaurant_id=p_restaurant),'[]'::jsonb)
 ) into result;
 return result;
end $$;
revoke all on function public.results_report(uuid,date) from public,anon;
grant execute on function public.results_report(uuid,date) to authenticated;

create or replace function public.origin_report(p_restaurant uuid,p_month date) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare tz text; m_start timestamptz; m_end timestamptz;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if p_month is null then raise exception 'INVALID_INPUT'; end if;
 select timezone into tz from restaurants where id=p_restaurant;
 m_start:=date_trunc('month',p_month)::date::timestamp at time zone tz;
 m_end:=(date_trunc('month',p_month)::date+interval '1 month')::timestamp at time zone tz;
 return coalesce((select jsonb_agg(jsonb_build_object('origin',k,'orders',n,'total_cents',t)
   || case when ch<>'propria' then jsonb_build_object('channel',ch) else '{}'::jsonb end order by t desc,k,ch)
  from (select case when channel<>'propria' then channel when fulfillment='mesa' then 'mesa' else coalesce(origin,'direto') end k,channel ch,count(*)::int n,sum(total_cents)::bigint t
        from orders where restaurant_id=p_restaurant and status='entregue' and created_at>=m_start and created_at<m_end group by 1,2) s),'[]'::jsonb);
end $$;
revoke all on function public.origin_report(uuid,date) from public,anon;
grant execute on function public.origin_report(uuid,date) to authenticated;

create or replace function public.finance_sales(p_restaurant uuid,p_from date,p_to date) returns jsonb
language sql stable security invoker set search_path=public as $$
 with r as (select rr.timezone tz,coalesce(f.card_fee_percent,0) cardp,coalesce(f.pix_fee_percent,0) pixp,
   rr.ifood_fee_percent ifoodp,rr.food99_fee_percent food99p
   from restaurants rr left join restaurant_finance_settings f on f.restaurant_id=rr.id where rr.id=p_restaurant),
 o as (
  select case when o.channel<>'propria' then o.channel when o.fulfillment='mesa' then 'mesa' else coalesce(o.payment_method,'outro') end m,o.total_cents,o.delivery_fee_cents,o.discount_cents
  from orders o,r where o.restaurant_id=p_restaurant and o.status='entregue'
   and o.created_at>=(p_from::timestamp at time zone r.tz) and o.created_at<(p_to::timestamp at time zone r.tz)),
 g as (select m,count(*)::int n,sum(total_cents)::bigint t from o group by m)
 select jsonb_build_object(
  'methods',coalesce((select jsonb_agg(jsonb_build_object('method',m,'orders',n,'total_cents',t)
     || case m when 'ifood' then jsonb_build_object('fee_cents',floor(t*coalesce((select ifoodp from r),0)/100.0)::bigint)
               when '99food' then jsonb_build_object('fee_cents',coalesce(floor(t*(select food99p from r)/100.0)::bigint,0))
               else '{}'::jsonb end order by t desc,m) from g),'[]'::jsonb),
  'items_cents',coalesce((select sum(total_cents-delivery_fee_cents+discount_cents) from o),0),
  'delivery_fees_cents',coalesce((select sum(delivery_fee_cents) from o),0),
  'discount_cents',coalesce((select sum(discount_cents) from o),0),
  'sold_cents',coalesce((select sum(total_cents) from o),0),
  'machine_fee_cents',floor(coalesce((select t from g where m='cartao'),0)*(select cardp from r)/100.0)::bigint
                     +floor(coalesce((select t from g where m='pix'),0)*(select pixp from r)/100.0)::bigint,
  'platform_fee_cents',floor(coalesce((select t from g where m='ifood'),0)*(select ifoodp from r)/100.0)::bigint
                     +coalesce(floor(coalesce((select t from g where m='99food'),0)*(select food99p from r)/100.0)::bigint,0))
$$;
revoke all on function public.finance_sales(uuid,date,date) from public,anon,authenticated;

create or replace function public.cash_day(p_restaurant uuid,p_day date) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare s jsonb; inc jsonb; inc_total bigint;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if p_day is null then raise exception 'INVALID_INPUT'; end if;
 s:=finance_sales(p_restaurant,p_day,p_day+1);
 select coalesce(jsonb_agg(jsonb_build_object('id',id,'description',description,'amount_cents',amount_cents) order by created_at),'[]'::jsonb),coalesce(sum(amount_cents),0)
  into inc,inc_total from finance_entries where restaurant_id=p_restaurant and kind='income' and entry_date=p_day;
 return s||jsonb_build_object('day',p_day,'other_income',inc,'other_income_cents',inc_total,
  'net_cents',(s->>'sold_cents')::bigint-(s->>'machine_fee_cents')::bigint-(s->>'platform_fee_cents')::bigint+inc_total);
end $$;
revoke all on function public.cash_day(uuid,date) from public,anon;
grant execute on function public.cash_day(uuid,date) to authenticated;

create or replace function public.finance_month(p_restaurant uuid,p_month date) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare m date; prev date; next_m date; s jsonb; ps jsonb; inc bigint; pinc bigint; exp bigint; pexp bigint; profit bigint; pprofit bigint;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if p_month is null then raise exception 'INVALID_INPUT'; end if;
 m:=date_trunc('month',p_month)::date; prev:=(m-interval '1 month')::date; next_m:=(m + interval '1 month')::date;
 s:=finance_sales(p_restaurant,m,next_m);
 ps:=finance_sales(p_restaurant,prev,m);
 select coalesce(sum(amount_cents) filter (where kind='income' and entry_date>=m and entry_date<next_m),0),
        coalesce(sum(amount_cents) filter (where kind='income' and entry_date>=prev and entry_date<m),0),
        coalesce(sum(amount_cents) filter (where kind='expense' and entry_date>=m and entry_date<next_m),0),
        coalesce(sum(amount_cents) filter (where kind='expense' and entry_date>=prev and entry_date<m),0)
  into inc,pinc,exp,pexp from finance_entries where restaurant_id=p_restaurant and entry_date>=prev and entry_date<next_m;
 profit:=(s->>'sold_cents')::bigint+inc-(s->>'machine_fee_cents')::bigint-(s->>'platform_fee_cents')::bigint-exp;
 pprofit:=(ps->>'sold_cents')::bigint+pinc-(ps->>'machine_fee_cents')::bigint-(ps->>'platform_fee_cents')::bigint-pexp;
 return jsonb_build_object('month',m,'sales',s,'other_income_cents',inc,'expenses_cents',exp,'profit_cents',profit,'previous_profit_cents',pprofit,
  'by_category',coalesce((select jsonb_agg(jsonb_build_object('category',category,'total_cents',t) order by t desc,category) from
    (select category,sum(amount_cents)::bigint t from finance_entries where restaurant_id=p_restaurant and kind='expense' and entry_date>=m and entry_date<next_m group by category) c),'[]'::jsonb),
  'entries',coalesce((select jsonb_agg(jsonb_build_object('id',id,'kind',kind,'description',description,'category',category,'amount_cents',amount_cents,'entry_date',entry_date,'due_date',due_date,'paid_at',paid_at) order by entry_date desc,created_at desc) from
    finance_entries where restaurant_id=p_restaurant and entry_date>=m and entry_date<next_m),'[]'::jsonb));
end $$;
revoke all on function public.finance_month(uuid,date) from public,anon;
grant execute on function public.finance_month(uuid,date) to authenticated;
