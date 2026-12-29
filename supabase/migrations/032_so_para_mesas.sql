-- 032: products served only at the table.
-- The owner marks a product (products.table_only) and it goes only in orders for a table: the menu does not
-- show it to whoever orders for pickup or delivery, and place_guest_order refuses it (TABLE_ONLY).
-- Nothing changes for the products already there: none is marked.
--
-- Applied BY HAND on the production Supabase project (SQL editor), after 031. Re-runnable. Running 031 again
-- after this one brings back the function without the refusal: run this one again too.

alter table public.products add column if not exists table_only boolean not null default false;
comment on column public.products.table_only is 'Only in orders for a table, never for pickup or delivery.';

-- Same function as 031, plus the refusal of a product only for tables in an order for pickup or delivery.
create or replace function public.place_guest_order(p_restaurant uuid,p_token_hash text,p_key uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=public,extensions as $$
declare guest guest_sessions; rest restaurants; previous orders; created orders; item jsonb; product products;
 prepared jsonb:='[]'; selected_ids uuid[]; removed text[]; additions jsonb; unit_price integer;
 fingerprint text; total integer:=0; contact_id uuid; local_time timestamp; new_contact boolean:=false;
 kind text; payment text; discount integer:=0; coupon text; origin_slug text; change_for integer; fee integer:=0; zone delivery_zones; addr jsonb; initial text; auto_pix payment_connections;
begin
 select * into guest from guest_sessions where restaurant_id=p_restaurant and token_hash=p_token_hash and expires_at>now() for update;
 if not found then raise exception 'SESSION_EXPIRED'; end if;
 fingerprint:=encode(digest(p_payload::text,'sha256'),'hex');
 select * into previous from orders where restaurant_id=p_restaurant and guest_session_id=guest.id and idempotency_key=p_key;
 if found then
  if previous.payload_hash<>fingerprint then raise exception 'IDEMPOTENCY_CONFLICT'; end if;
  return jsonb_build_object('id',previous.id,'number',previous.number,'total_cents',previous.total_cents,'status',previous.status,'discount_cents',previous.discount_cents,'pix_auto',previous.pix_state is not null);
 end if;
 if (select count(*) from orders where guest_session_id=guest.id and created_at>now()-interval '1 minute')>=3 then raise exception 'RATE_LIMITED'; end if;
 select * into rest from restaurants where id=p_restaurant for share;
 if not rest.accepting_orders then raise exception 'CLOSED'; end if;
 local_time:=now() at time zone rest.timezone;
 if not exists(select 1 from jsonb_array_elements(rest.opening_hours) h where (h->>'day')::int=extract(dow from local_time)::int and local_time::time >= (h->>'open')::time and local_time::time < (h->>'close')::time) then raise exception 'CLOSED'; end if;
 kind:=coalesce(p_payload->>'fulfillment','mesa');
 if kind not in ('mesa','retirada','entrega') then raise exception 'INVALID_INPUT'; end if;
 if kind='mesa' then
  if not exists(select 1 from dining_tables where id=(p_payload->>'table_id')::uuid and restaurant_id=p_restaurant and active) then raise exception 'INVALID_TABLE'; end if;
 else
  if kind='retirada' and not rest.pickup_enabled then raise exception 'PICKUP_DISABLED'; end if;
  if kind='entrega' and not rest.delivery_enabled then raise exception 'DELIVERY_DISABLED'; end if;
  payment:=p_payload->>'payment_method';
  if payment is null or payment not in ('dinheiro','cartao','cartao_online','pix') then raise exception 'INVALID_PAYMENT'; end if;
  -- The provider asks for the payer's e-mail; the card itself never comes here.
  if payment='cartao_online' and (length(trim(coalesce(p_payload->>'payer_email','')))>128
   or trim(coalesce(p_payload->>'payer_email','')) !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$') then raise exception 'INVALID_CUSTOMER'; end if;
  change_for:=nullif(p_payload->>'change_for_cents','')::integer;
 end if;
 if kind='entrega' then
  addr:=p_payload->'address';
  if jsonb_typeof(addr)<>'object' then raise exception 'INVALID_ADDRESS'; end if;
  select * into zone from delivery_zones where id=(addr->>'zone_id')::uuid and restaurant_id=p_restaurant and active for share;
  if not found then raise exception 'INVALID_ZONE'; end if;
  -- The customer confirmed this fee in the checkout; a changed fee must be confirmed again.
  if (p_payload->>'expected_fee_cents')::integer is distinct from zone.fee_cents then raise exception 'PRICE_CHANGED'; end if;
  if length(trim(coalesce(addr->>'street',''))) not between 3 and 150 or length(trim(coalesce(addr->>'number',''))) not between 1 and 20
   or length(coalesce(addr->>'complement',''))>80 or length(coalesce(addr->>'reference',''))>150 then raise exception 'INVALID_ADDRESS'; end if;
 end if;
 -- Table orders: name and WhatsApp are optional (a typed WhatsApp must still be valid).
 if kind='mesa' then
  if length(trim(coalesce(p_payload->>'name',''))) > 80 or coalesce(p_payload->>'phone','') !~ '^([0-9]{10,11})?$' then raise exception 'INVALID_CUSTOMER'; end if;
 elsif length(trim(coalesce(p_payload->>'name',''))) not between 2 and 80 or coalesce(p_payload->>'phone','') !~ '^[0-9]{10,11}$' then raise exception 'INVALID_CUSTOMER'; end if;
 if jsonb_typeof(p_payload->'items')<>'array' or jsonb_array_length(p_payload->'items') not between 1 and 50 then raise exception 'INVALID_ITEMS'; end if;
 -- Lock catalog rows in deterministic order to prevent concurrent price changes/deadlocks.
 perform p.id from products p where p.restaurant_id=p_restaurant and p.id in(select (v->>'product_id')::uuid from jsonb_array_elements(p_payload->'items') v) order by p.id for share;
 for item in select * from jsonb_array_elements(p_payload->'items') loop
  select * into product from products where id=(item->>'product_id')::uuid and restaurant_id=p_restaurant;
  if not found or not product.published or not product.available or product.archived then raise exception 'UNAVAILABLE'; end if;
  if product.table_only and kind<>'mesa' then raise exception 'TABLE_ONLY'; end if;
  if not exists(select 1 from categories where id=product.category_id and restaurant_id=p_restaurant and visible) then raise exception 'UNAVAILABLE'; end if;
  if (item->>'quantity')::integer not between 1 and 20 or length(coalesce(item->>'note',''))>300 then raise exception 'INVALID_QUANTITY'; end if;
  if jsonb_typeof(coalesce(item->'option_ids','[]'))<>'array' or jsonb_typeof(coalesce(item->'removed_ingredients','[]'))<>'array' then raise exception 'OPTIONS_CHANGED'; end if;
  selected_ids:=array(select v::uuid from jsonb_array_elements_text(coalesce(item->'option_ids','[]')) v);
  removed:=array(select v from jsonb_array_elements_text(coalesce(item->'removed_ingredients','[]')) v);
  if cardinality(selected_ids)>30 or cardinality(selected_ids)<>(select count(distinct v) from unnest(selected_ids) v)
   or not valid_ingredient_list(removed) or not removed <@ product.removable_ingredients then raise exception 'OPTIONS_CHANGED'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',o.id,'name',o.name,'price_cents',o.price_cents) order by o.id),'[]'),product.price_cents+coalesce(sum(o.price_cents),0)
   into additions,unit_price from product_options o join product_option_links l on l.option_id=o.id and l.restaurant_id=o.restaurant_id
   where o.restaurant_id=p_restaurant and l.product_id=product.id and o.active and o.id=any(selected_ids);
  if jsonb_array_length(additions)<>cardinality(selected_ids) then raise exception 'OPTIONS_CHANGED'; end if;
  if unit_price is distinct from (item->>'expected_price')::integer then raise exception 'PRICE_CHANGED'; end if;
  prepared:=prepared||jsonb_build_array(jsonb_build_object('product_id',product.id,'product_name',product.name,'price',unit_price,'quantity',(item->>'quantity')::integer,'note',coalesce(item->>'note',''),'removed',to_jsonb(removed),'additions',additions));
  total:=total+unit_price*(item->>'quantity')::integer;
 end loop;
 coupon:=nullif(upper(trim(coalesce(p_payload->>'coupon_code',''))),'');
 if coupon is not null then
  discount:=coupon_discount(p_restaurant,coupon,total);
  if discount is distinct from (p_payload->>'expected_discount_cents')::integer then raise exception 'PRICE_CHANGED'; end if;
 end if;
 if kind='entrega' then
  if total<rest.delivery_min_order_cents then raise exception 'BELOW_MINIMUM'; end if;
  fee:=zone.fee_cents;
 end if;
 total:=total-discount+fee;
 -- A coupon worth the whole order is rejected: orders.total_cents must stay positive.
 if total<=0 then raise exception 'COUPON_EXCEEDS_TOTAL'; end if;
 origin_slug:=nullif(p_payload->>'origin','');
 if not (kind<>'mesa' and origin_slug is not null and (origin_slug in ('ifood','instagram') or exists(select 1 from order_origins where restaurant_id=p_restaurant and slug=origin_slug))) then origin_slug:=null; end if;
 if change_for is not null and (payment<>'dinheiro' or change_for<total) then raise exception 'INVALID_CHANGE'; end if;
 -- A working connection (Profissional) charges by itself. Without one, Pix goes on with the fixed key and
 -- the click; the card needs it, and the owner's switch.
 if kind<>'mesa' and payment in ('pix','cartao_online') and restaurant_plan(p_restaurant)='profissional' then
  select * into auto_pix from payment_connections where restaurant_id=p_restaurant and broken_at is null and (payment='pix' or card_enabled) for share;
 end if;
 if payment='cartao_online' and auto_pix.restaurant_id is null then raise exception 'INVALID_PAYMENT'; end if;
 initial:=case
  when auto_pix.restaurant_id is not null or (kind<>'mesa' and payment='pix' and exists(select 1 from restaurant_pix where restaurant_id=p_restaurant)) then 'aguardando_pagamento'
  when kind='mesa' or rest.auto_accept_orders then 'recebido'
  else 'aguardando_aceite' end;
 insert into orders(restaurant_id,guest_session_id,table_id,customer_name,customer_phone,total_cents,idempotency_key,payload_hash,status,fulfillment,delivery_fee_cents,payment_method,change_for_cents,estimate_minutes,coupon_code,discount_cents,origin,pix_state)
 values(p_restaurant,guest.id,case when kind='mesa' then (p_payload->>'table_id')::uuid end,trim(coalesce(p_payload->>'name','')),coalesce(p_payload->>'phone',''),total,p_key,fingerprint,initial,kind,fee,payment,change_for,
  case when kind='entrega' and initial='recebido' then least(zone.estimate_minutes,180) end,coupon,discount,origin_slug,case when auto_pix.restaurant_id is not null then 'criando' end) returning * into created;
 if auto_pix.restaurant_id is not null then
  insert into order_payments(order_id,restaurant_id,provider,account_id,amount_cents,expires_at,payer_email)
  values(created.id,p_restaurant,auto_pix.provider,auto_pix.account_id,total,now()+interval '30 minutes',case when payment='cartao_online' then trim(p_payload->>'payer_email') end);
 end if;
 if kind='entrega' then
  insert into order_addresses(order_id,restaurant_id,zone_id,zone_name,street,number,complement,reference)
  values(created.id,p_restaurant,zone.id,zone.name,trim(addr->>'street'),trim(addr->>'number'),trim(coalesce(addr->>'complement','')),trim(coalesce(addr->>'reference','')));
 end if;
 for item in select * from jsonb_array_elements(prepared) loop
  insert into order_items(restaurant_id,order_id,product_id,product_name,unit_price_cents,quantity,note,removed_ingredients,add_ons)
  values(p_restaurant,created.id,(item->>'product_id')::uuid,item->>'product_name',(item->>'price')::integer,(item->>'quantity')::integer,item->>'note',array(select v from jsonb_array_elements_text(item->'removed') v),item->'additions');
 end loop;
 insert into order_status_events(restaurant_id,order_id,status) values(p_restaurant,created.id,initial);
 -- No WhatsApp (table order): no contact to save.
 if coalesce(p_payload->>'phone','')<>'' then
 insert into contacts(restaurant_id,name,phone,marketing_status) values(p_restaurant,coalesce(nullif(trim(coalesce(p_payload->>'name','')),''),'Cliente'),p_payload->>'phone',case when (p_payload->>'marketing_consent')::boolean then 'authorized' else 'not_authorized' end)
 on conflict(restaurant_id,phone) do nothing returning id into contact_id;
 new_contact:=contact_id is not null;
 if new_contact then
  insert into marketing_consent_events(restaurant_id,contact_id,action,text_version,consent_text,source)
  values(p_restaurant,contact_id,case when (p_payload->>'marketing_consent')::boolean then 'authorized' else 'not_authorized' end,'1','Quero receber novidades e ofertas do '||rest.name||' no WhatsApp. Posso cancelar quando quiser.','checkout');
 else
  update contacts set last_seen_at=now() where restaurant_id=p_restaurant and phone=p_payload->>'phone';
 end if;
 end if;
 return jsonb_build_object('id',created.id,'number',created.number,'total_cents',created.total_cents,'status',created.status,'discount_cents',created.discount_cents,'pix_auto',created.pix_state is not null);
end $$;
revoke all on function public.place_guest_order(uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.place_guest_order(uuid,text,uuid,jsonb) to service_role;
