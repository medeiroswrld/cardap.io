-- 026: iFood homologation (Order module). Checked on 2026-12-22 against the official criteria:
--   https://developer.ifood.com.br/pt-BR/docs/food/guides/modules/order/homologation
--   https://developer.ifood.com.br/pt-BR/docs/food/guides/modules/order/workflow
--
-- 1. readyToPickup for every platform order that gets ready, the restaurant's own delivery
--    included: iFood wants "pronto" notified via /readyToPickup BEFORE /dispatch.
-- 2. orders.external_info: what the platform asks the board and the ticket to show (payment with
--    the card brand, cash to collect, CPF/CNPJ for the invoice, pickup code, delivery and order
--    notes, each discount and who pays it). Written once by create_platform_order.
-- 3. orders.delivery_code_required: iFood asked for the customer's delivery code
--    (DELIVERY_DROP_CODE_REQUESTED). The board and the courier app ask for the code and the server
--    checks it with iFood (verifyDeliveryCode) before marking the order delivered.
-- Privacy: external_info holds only the fields above, never the raw payload; the CPF/CNPJ is
-- there only when the customer gave it for the invoice, and erasing the customer clears it (5).
--
-- Applied BY HAND on the production Supabase project (SQL editor), after 024. Re-runnable.

alter table public.orders
  add column if not exists external_info jsonb,
  add column if not exists delivery_code_required boolean not null default false;
alter table public.orders drop constraint if exists orders_external_info_object;
alter table public.orders add constraint orders_external_info_object
  check (external_info is null or jsonb_typeof(external_info) = 'object');

-- ---------------------------------------------------------------------------
-- (1) Board transitions: as in 024, except that 'ready' is queued for every platform order
-- entering pronto from em_preparo (024 skipped the restaurant's own delivery).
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
   -- Pickup, platform couriers and the restaurant's own delivery alike (iFood: readyToPickup before dispatch).
   when p_status='pronto' and existing.status='em_preparo' then 'ready'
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

-- ---------------------------------------------------------------------------
-- (2) Platform orders: as in 024, plus external_info (p_order->'info', nulls stripped).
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
  channel,external_id,external_display_id,external_logistics,scheduled_for,external_payload,external_store_id,external_created_at,external_info)
 values(v_rest.id,coalesce(p_order#>>'{customer,name}',''),coalesce(p_order#>>'{customer,phone}',''),(p_order->>'totalCents')::integer,
  v_status,gen_random_uuid(),md5(p_order::text),
  v_fulfillment,case when v_fulfillment='entrega' then coalesce((p_order->>'deliveryFeeCents')::integer,0) else 0 end,
  v_method,case when v_method='dinheiro' then (p_order#>>'{payment,changeForCents}')::integer end,coalesce((p_order->>'discountCents')::integer,0),
  p_channel,v_ext,p_order->>'displayId',coalesce((p_order->>'externalLogistics')::boolean,false),
  (p_order->>'scheduledFor')::timestamptz,
  case when nullif(trim(coalesce(p_order->>'originalType','')),'') is not null
   then jsonb_build_object('orderType',left(p_order->>'originalType',40)) end,v_store,
  least(coalesce((p_order->>'createdAt')::timestamptz,now()),now()),
  case when jsonb_typeof(p_order->'info')='object' then jsonb_strip_nulls(p_order->'info') end)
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

-- ---------------------------------------------------------------------------
-- (3) iFood DELIVERY_DROP_CODE_REQUESTED: the order is concluded on iFood only with the
-- customer's code (verifyDeliveryCode). NOT_FOUND while the order is not imported yet (the event
-- stays pending and the reconcile retries it).
-- ---------------------------------------------------------------------------
create or replace function public.marketplace_delivery_code_requested(p_channel text,p_external_id text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare v_id uuid; v_status text;
begin
 if p_channel is null or p_channel not in ('ifood','99food') or length(trim(coalesce(p_external_id,'')))=0 then
  raise exception 'INVALID_INPUT';
 end if;
 update orders set delivery_code_required=true where channel=p_channel and external_id=p_external_id
 returning id,status into v_id,v_status;
 if v_id is null then raise exception 'NOT_FOUND'; end if;
 return jsonb_build_object('id',v_id,'applied',true,'status',v_status);
end $$;

-- ---------------------------------------------------------------------------
-- (4) Courier app. courier_me: as in 023, plus per order whether the customer's delivery code
-- is needed, the delivery notes and the cash to collect (platform orders). No CPF/CNPJ here.
-- courier_delivery_code_target: the checks of courier_finish_order (device, run em_rota, the
-- courier's own order out for delivery), then what the route needs to check the code.
-- ---------------------------------------------------------------------------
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
    'delivery_issue',o.delivery_issue,
    'delivery_code_required',o.channel<>'propria' and o.delivery_code_required and o.external_logistics is not true,
    'delivery_notes',nullif(trim(coalesce(o.external_info->>'deliveryNotes','')),''),
    'cash_due_cents',case when jsonb_typeof(o.external_info->'cashDueCents')='number' then (o.external_info->>'cashDueCents')::integer end)
    order by o.created_at,o.id),'[]'::jsonb) into v_orders
  from orders o left join order_addresses a on a.order_id=o.id
  where o.run_id=v_run.id and o.restaurant_id=d.restaurant_id and o.status in ('pronto','saiu_para_entrega');
  v_out:=jsonb_build_object('id',v_run.id,'status',v_run.status,'orders',v_orders);
 end if;
 return jsonb_build_object('restaurant',jsonb_build_object('id',v_rest.id,'name',v_rest.name),
  'courier',jsonb_build_object('name',v_courier.name),
  'tracking',restaurant_plan(d.restaurant_id)='profissional','run',v_out);
end $$;

create or replace function public.courier_delivery_code_target(p_token_hash text,p_order uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare d courier_devices; v_ord orders;
begin
 d:=courier_auth(p_token_hash);
 select o.* into v_ord from orders o join delivery_runs r on r.id=o.run_id and r.restaurant_id=o.restaurant_id
 where o.id=p_order and o.restaurant_id=d.restaurant_id and r.courier_id=d.courier_id
   and r.status='em_rota' and o.status='saiu_para_entrega';
 -- Same answer as courier_finish_order for a stale screen (409), never a token failure.
 if not found then raise exception 'RUN_NOT_ACTIVE'; end if;
 return jsonb_build_object('channel',v_ord.channel,'external_id',v_ord.external_id,
  'required',v_ord.channel<>'propria' and v_ord.delivery_code_required and v_ord.external_logistics is not true);
end $$;

do $$ declare f text; begin
 foreach f in array array['marketplace_delivery_code_requested(text,text)','courier_delivery_code_target(text,uuid)'] loop
  execute format('revoke all on function public.%s from public, anon, authenticated', f);
  execute format('grant execute on function public.%s to service_role', f);
 end loop;
end $$;

-- ---------------------------------------------------------------------------
-- (5) Erasure: as in 024, plus external_info (CPF/CNPJ, notes) of the customer's platform orders.
-- ---------------------------------------------------------------------------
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
      external_info = null,
      cancel_request = null
    where restaurant_id = p_restaurant and customer_phone = c.phone;
  get diagnostics affected = row_count;
  delete from marketing_consent_events where restaurant_id = p_restaurant and contact_id = c.id;
  delete from contacts where id = c.id and restaurant_id = p_restaurant;
  insert into data_erasure_events(restaurant_id, actor_id, orders_affected) values (p_restaurant, auth.uid(), affected);
  return jsonb_build_object('orders_affected', affected);
end $$;
