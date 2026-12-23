-- 031: card paid on the menu. The customer pays on the provider's own page (Mercado Pago's hosted checkout)
-- and the order confirms itself with the machinery of the automatic Pix (030).
-- Spec: docs/superpowers/specs/2026-12-23-t-cartao-online-design.md
--
-- * orders.payment_method gets 'cartao_online'. orders.pix_state keeps its name and now tells the situation
--   of any payment made through the menu.
-- * An order has at most one charge that can be paid. The server closes it at the provider before
--   restart_order_payment puts another in its place; its id stays in past_ids, so a late notice about it is
--   recognized and never touches the order.
-- * No card data comes here: only the payer's e-mail, which the provider asks for, erased when the
--   payment ends.
-- * Off until the owner turns it on (card_enabled), because of the fee and of disputed purchases.
--
-- Applied BY HAND on the production Supabase project (SQL editor), after 030. Re-runnable. 030 no longer
-- runs again after this one: it stops with an error and changes nothing.

alter table public.orders drop constraint if exists orders_payment_method_check;
alter table public.orders add constraint orders_payment_method_check
 check (payment_method in ('dinheiro','cartao','cartao_online','pix','online'));
alter table public.orders drop constraint if exists orders_pix_state_check;
alter table public.orders add constraint orders_pix_state_check check (pix_state is null or pix_state in (
 'criando','pendente',
 'recusado', -- the card was refused or its page could not be opened: another card, Pix or the end of the time
 'manual','pago','divergente','pago_cancelado','cancelar','cancelado','devolver','devolvido','devolucao_recusada','resolvido'
));
drop index if exists public.orders_pix_open;
create index orders_pix_open on public.orders(restaurant_id)
 where pix_state in ('criando','pendente','recusado','cancelar','devolver','pago_cancelado','devolucao_recusada');

alter table public.payment_connections add column if not exists card_enabled boolean not null default false;
alter table public.order_payments add column if not exists payer_email text;
alter table public.order_payments add column if not exists past_ids text[] not null default '{}';
create index if not exists order_payments_past on public.order_payments using gin (past_ids);
comment on column public.order_payments.qr_code is 'What the customer pays with: the Pix code or, for a card, the address of the provider''s page.';
comment on column public.order_payments.past_ids is 'Charges closed at the provider and replaced by another one of the same order.';
-- Null: the card machine's fee.
alter table public.restaurant_finance_settings add column if not exists online_card_fee_percent numeric(4,2)
 check (online_card_fee_percent between 0 and 15);

-- ---------------------------------------------------------------------------
-- (1) Connection
-- ---------------------------------------------------------------------------

create or replace function public.payments_open(p_restaurant uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select exists(select 1 from orders where restaurant_id=p_restaurant
  and pix_state in ('criando','pendente','recusado','cancelar','devolver') and created_at>now()-interval '2 hours')
$$;

-- As in 030. What was still open with this account is asked about again right away, however many tries it used
-- up while nobody could ask: a charge may have been paid meanwhile.
create or replace function public.save_payment_connection(p_restaurant uuid,p_provider text,p_account text,p_live boolean,p_access text,p_access_expires timestamptz,p_refresh text,p_renew_after timestamptz) returns void
language plpgsql security definer set search_path=public as $$
declare previous payment_connections;
begin
 select * into previous from payment_connections where restaurant_id=p_restaurant for update;
 -- Open charges belong to the account that created them.
 if found and (previous.provider<>p_provider or previous.account_id<>p_account) and payments_open(p_restaurant) then raise exception 'PAYMENT_PENDING'; end if;
 insert into payment_connections(restaurant_id,provider,account_id,live_mode,access_token,access_expires_at,refresh_token,renew_after)
 values(p_restaurant,p_provider,p_account,p_live,p_access,p_access_expires,p_refresh,p_renew_after)
 on conflict(restaurant_id) do update set provider=excluded.provider,account_id=excluded.account_id,connected_at=now();
 -- The newest tokens serve every restaurant of this account; a renewal in progress loses its lease.
 update payment_connections set live_mode=p_live,access_token=p_access,access_expires_at=p_access_expires,refresh_token=p_refresh,
  renew_after=p_renew_after,refreshing_until=null,broken_at=null,updated_at=now()
 where provider=p_provider and account_id=p_account;
 update order_payments p set attempts=0,checked_at=null,updated_at=now() from orders o
 where o.id=p.order_id and p.provider=p_provider and p.account_id=p_account and p.attempts>0
  and o.pix_state in ('criando','pendente','recusado','cancelar','devolver');
end $$;

-- Owner only. The plan is checked where the card is offered and charged.
create or replace function public.set_online_card(p_restaurant uuid,p_enabled boolean) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 update payment_connections set card_enabled=coalesce(p_enabled,false) where restaurant_id=p_restaurant;
 if not found then raise exception 'NOT_FOUND'; end if;
end $$;

create or replace function public.payment_status(p_restaurant uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare c payment_connections;
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 select * into c from payment_connections where restaurant_id=p_restaurant;
 if not found then return jsonb_build_object('connected',false,'card',false); end if;
 return jsonb_build_object('connected',true,'provider',c.provider,'live',c.live_mode,'broken',c.broken_at is not null,'connected_at',c.connected_at,'card',c.card_enabled);
end $$;

-- The menu offers the card with a working connection (Profissional) and the owner's switch.
create or replace function public.restaurant_card_enabled(p_restaurant uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select exists(select 1 from payment_connections where restaurant_id=p_restaurant and broken_at is null and card_enabled)
  and restaurant_plan(p_restaurant)='profissional'
$$;

-- ---------------------------------------------------------------------------
-- (2) Charges: as in 030, plus the refused card, the charges left behind and what a card charge needs.
-- ---------------------------------------------------------------------------

create or replace function public.order_pix_on_close() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 if new.status in ('cancelado','recusado') and old.status is distinct from new.status then
  if new.pix_state in ('criando','pendente','recusado') then
   new.pix_state:='cancelar';
   update order_payments set attempts=0,checked_at=null,payer_email=null,updated_at=now() where order_id=new.id;
  elsif new.pix_state in ('pago','divergente') then
   new.pix_state:='devolver';
   update order_payments set attempts=0,checked_at=null,key_round=key_round+1,updated_at=now() where order_id=new.id;
  end if;
 end if;
 return new;
end $$;

drop function if exists public.claim_order_payments(integer,integer,integer,uuid,uuid);
create function public.claim_order_payments(p_limit integer,p_lease_seconds integer,p_min_age_seconds integer,p_restaurant uuid default null,p_order uuid default null)
returns table(order_id uuid,order_number bigint,restaurant_id uuid,provider text,account_id text,external_id text,amount_cents integer,expires_at timestamptz,key_round integer,attempts integer,pix_state text,order_status text,card jsonb)
language sql security definer set search_path=public as $$
 with due as (
  select p.order_id from order_payments p join orders o on o.id=p.order_id
  where o.pix_state in ('criando','pendente','recusado','cancelar','devolver')
   -- An unpaid charge is dropped after a week. A cancellation or a refund is owed however old the order
   -- is, until it has failed for about as long.
   and (o.pix_state in ('cancelar','devolver') or p.created_at>now()-interval '7 days') and p.attempts<200
   and (p_order is null or p.order_id=p_order)
   and (p_restaurant is null or p.restaurant_id=p_restaurant)
   and (p.lease_until is null or p.lease_until<now())
   and (p.checked_at is null or p.checked_at<=now()-make_interval(secs=>greatest(coalesce(p_min_age_seconds,0),
     case when p.attempts=0 or (p_order is not null and coalesce(p_min_age_seconds,0)=0) then 0
      -- Sooner while the customer is on the screen waiting for the code or for the answer. Past the time to
      -- pay, a card under review can take days: the open screen asks less and less, so that its tries last.
      when p_order is not null then greatest(least(120,case when o.pix_state='criando' then 5 else 15 end*p.attempts),
       case when o.pix_state in ('pendente','cancelar') then least(3600,(extract(epoch from now()-p.expires_at)/6)::integer) else 0 end)
      else least(3600,(15*power(2,least(p.attempts,8)))::integer) end)))
  order by p.checked_at nulls first
  limit greatest(coalesce(p_limit,1),1)
  for update of p skip locked
 )
 update order_payments p set lease_until=now()+make_interval(secs=>greatest(coalesce(p_lease_seconds,30),1)),checked_at=now()
 from due,orders o,restaurants r where p.order_id=due.order_id and o.id=p.order_id and r.id=p.restaurant_id
 returning p.order_id,o.number,p.restaurant_id,p.provider,p.account_id,p.external_id,p.amount_cents,p.expires_at,p.key_round,p.attempts,o.pix_state,o.status,
  case when o.payment_method='cartao_online' then jsonb_build_object('email',p.payer_email,'name',o.customer_name,'phone',o.customer_phone,'restaurant',r.name,'slug',r.slug) end
$$;

-- The charge a notice talks about: by its id at the provider, now or before another took its place (past),
-- or, when the notice outran our own record of the new charge, by the order it carries.
drop function if exists public.find_order_payment(text,text,uuid);
create function public.find_order_payment(p_provider text,p_external_id text,p_order uuid default null)
returns table(order_id uuid,order_number bigint,restaurant_id uuid,provider text,account_id text,external_id text,amount_cents integer,expires_at timestamptz,key_round integer,attempts integer,pix_state text,order_status text,card jsonb,past boolean)
language sql stable security definer set search_path=public as $$
 select p.order_id,o.number,p.restaurant_id,p.provider,p.account_id,p.external_id,p.amount_cents,p.expires_at,p.key_round,p.attempts,o.pix_state,o.status,
  case when o.payment_method='cartao_online' then jsonb_build_object('email',p.payer_email,'name',o.customer_name,'phone',o.customer_phone,'restaurant',r.name,'slug',r.slug) end,hit.past
 from (
  select q.order_id id,false past,1 rank from order_payments q where q.provider=p_provider and q.external_id=p_external_id
  union all
  select q.order_id,true,2 from order_payments q where q.provider=p_provider and q.past_ids @> array[p_external_id]
  union all
  select q.order_id,false,3 from order_payments q where q.provider=p_provider and q.order_id=p_order and q.external_id is null
  order by rank limit 1
 ) hit join order_payments p on p.order_id=hit.id join orders o on o.id=p.order_id join restaurants r on r.id=p.restaurant_id
$$;

create or replace function public.settle_order_payment(p_order uuid,p_external_id text,p_paid_cents integer) returns text
language plpgsql security definer set search_path=public as $$
declare o orders; p order_payments;
begin
 select * into o from orders where id=p_order for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 select * into p from order_payments where order_id=p_order for update;
 if not found or p.external_id is distinct from p_external_id then raise exception 'NOT_FOUND'; end if;
 if o.pix_state not in ('criando','pendente','recusado','manual','cancelar','cancelado') then return 'repetido'; end if;
 update order_payments set paid_cents=p_paid_cents,paid_at=now(),attempts=0,last_error=null,payer_email=null,updated_at=now() where order_id=p_order;
 if o.status in ('cancelado','recusado') then
  update orders set pix_state='pago_cancelado' where id=p_order;
  return 'pago_cancelado';
 end if;
 if p_paid_cents is distinct from p.amount_cents then
  update orders set pix_state='divergente' where id=p_order;
  return 'divergente';
 end if;
 update orders set pix_state='pago' where id=p_order;
 -- Already confirmed by hand: only the Pix changes.
 if o.status<>'aguardando_pagamento' then return 'pago'; end if;
 perform apply_order_transition(o.restaurant_id,p_order,'aguardando_pagamento','recebido',null,null,null,null);
 return 'confirmado';
end $$;

create or replace function public.close_order_payment(p_order uuid,p_reason text) returns text
language plpgsql security definer set search_path=public as $$
declare o orders;
begin
 select * into o from orders where id=p_order for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 if o.pix_state not in ('criando','pendente','recusado','cancelar') then return 'repetido'; end if;
 if o.status='aguardando_pagamento' then
  perform apply_order_transition(o.restaurant_id,p_order,'aguardando_pagamento','cancelado',p_reason,null,null,null);
 end if;
 update orders set pix_state='cancelado' where id=p_order;
 update order_payments set payer_email=null,updated_at=now() where order_id=p_order;
 return 'cancelado';
end $$;

-- The card did not go through, or its page could not be opened (p_external_id null): the order stands and
-- the customer chooses what to do. Returns the resulting pix_state.
create or replace function public.refuse_order_payment(p_order uuid,p_external_id text) returns text
language plpgsql security definer set search_path=public as $$
declare o orders;
begin
 select * into o from orders where id=p_order for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 if o.payment_method is distinct from 'cartao_online' or o.status<>'aguardando_pagamento' or o.pix_state not in ('criando','pendente')
  or not exists(select 1 from order_payments where order_id=p_order and external_id is not distinct from p_external_id) then return o.pix_state; end if;
 update orders set pix_state='recusado' where id=p_order;
 return 'recusado';
end $$;

-- Another card, or Pix, in place of p_external_id, which the server has just closed at the provider (null:
-- there was none). The new charge is created by the server; the time to pay stays the same. False: the
-- order changed meanwhile (paid, cancelled, out of time) or too many cards were tried (Pix is still possible).
-- The e-mail stays with a Pix too, until the payment ends: use_manual_pix may need it.
create or replace function public.restart_order_payment(p_order uuid,p_external_id text,p_method text) returns boolean
language plpgsql security definer set search_path=public as $$
declare o orders; p order_payments;
begin
 if p_method is null or p_method not in ('cartao_online','pix') then raise exception 'INVALID_PAYMENT'; end if;
 select * into o from orders where id=p_order for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 select * into p from order_payments where order_id=p_order for update;
 if not found or o.payment_method is distinct from 'cartao_online' or o.status<>'aguardando_pagamento' or o.pix_state not in ('pendente','recusado')
  or p.external_id is distinct from p_external_id or p.expires_at<=now()
  or (p_method='cartao_online' and cardinality(p.past_ids)>=10) then return false; end if;
 update order_payments set past_ids=case when external_id is null then past_ids else past_ids||external_id end,external_id=null,qr_code=null,
  key_round=key_round+1,attempts=0,checked_at=null,last_error=null,updated_at=now() where order_id=p_order;
 update orders set pix_state='criando',payment_method=p_method where id=p_order;
 return true;
end $$;

-- What takes over when the provider makes no Pix: the restaurant's fixed key or, without one, the card the
-- order came from (only then there is an e-mail), so that the customer still has a way to pay.
create or replace function public.use_manual_pix(p_order uuid) returns boolean
language plpgsql security definer set search_path=public as $$
declare o orders;
begin
 select * into o from orders where id=p_order for update;
 if not found or o.payment_method is distinct from 'pix' or o.pix_state is distinct from 'criando' or o.status<>'aguardando_pagamento'
  or exists(select 1 from order_payments where order_id=p_order and external_id is not null) then return false; end if;
 if exists(select 1 from restaurant_pix where restaurant_id=o.restaurant_id) then
  update orders set pix_state='manual' where id=p_order;
  update order_payments set payer_email=null,updated_at=now() where order_id=p_order;
 elsif exists(select 1 from order_payments where order_id=p_order and payer_email is not null) then
  update orders set pix_state='recusado',payment_method='cartao_online' where id=p_order;
 else return false; end if;
 return true;
end $$;

do $$ declare f text; begin
 foreach f in array array[
  'payments_open(uuid)','save_payment_connection(uuid,text,text,boolean,text,timestamptz,text,timestamptz)','use_manual_pix(uuid)',
  'claim_order_payments(integer,integer,integer,uuid,uuid)','find_order_payment(text,text,uuid)',
  'settle_order_payment(uuid,text,integer)','close_order_payment(uuid,text)','refuse_order_payment(uuid,text)',
  'restart_order_payment(uuid,text,text)'] loop
  execute format('revoke all on function public.%s from public, anon, authenticated', f);
  execute format('grant execute on function public.%s to service_role', f);
 end loop;
 foreach f in array array['set_online_card(uuid,boolean)','payment_status(uuid)'] loop
  execute format('revoke all on function public.%s from public, anon', f);
  execute format('grant execute on function public.%s to authenticated', f);
 end loop;
 execute 'revoke all on function public.restaurant_card_enabled(uuid) from public';
 execute 'grant execute on function public.restaurant_card_enabled(uuid) to anon, authenticated, service_role';
 execute 'revoke all on function public.order_pix_on_close() from public, anon, authenticated';
end $$;

-- ---------------------------------------------------------------------------
-- (3) New orders: as in 030, plus the card (payer_email, card_enabled).
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- (4) Finance: as in 020 and 024, plus the fee of the card paid on the menu.
-- ---------------------------------------------------------------------------

-- p_online_card null: keeps what is stored (the screen does not always show that field).
drop function if exists public.save_payment_fees(uuid,numeric,numeric);
create or replace function public.save_payment_fees(p_restaurant uuid,p_card numeric,p_pix numeric,p_online_card numeric default null) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 if p_card is null or p_pix is null or p_card<0 or p_card>15 or p_pix<0 or p_pix>15 or p_online_card<0 or p_online_card>15 then raise exception 'INVALID_INPUT'; end if;
 insert into restaurant_finance_settings(restaurant_id,card_fee_percent,pix_fee_percent,online_card_fee_percent,updated_at)
 values(p_restaurant,round(p_card,2),round(p_pix,2),round(p_online_card,2),now())
 on conflict(restaurant_id) do update set card_fee_percent=excluded.card_fee_percent,pix_fee_percent=excluded.pix_fee_percent,
  online_card_fee_percent=coalesce(excluded.online_card_fee_percent,restaurant_finance_settings.online_card_fee_percent),updated_at=now();
end $$;
revoke all on function public.save_payment_fees(uuid,numeric,numeric,numeric) from public,anon;
grant execute on function public.save_payment_fees(uuid,numeric,numeric,numeric) to authenticated;

-- online_card_fee_percent null: it has no fee of its own, so the machine's is the one used.
create or replace function public.get_payment_fees(p_restaurant uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare f restaurant_finance_settings;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 select * into f from restaurant_finance_settings where restaurant_id=p_restaurant;
 return jsonb_build_object('card_fee_percent',coalesce(f.card_fee_percent,0),'pix_fee_percent',coalesce(f.pix_fee_percent,0),
  'online_card_fee_percent',f.online_card_fee_percent);
end $$;
revoke all on function public.get_payment_fees(uuid) from public,anon;
grant execute on function public.get_payment_fees(uuid) to authenticated;

create or replace function public.finance_sales(p_restaurant uuid,p_from date,p_to date) returns jsonb
language sql stable security invoker set search_path=public as $$
 with r as (select rr.timezone tz,coalesce(f.card_fee_percent,0) cardp,coalesce(f.pix_fee_percent,0) pixp,
   coalesce(f.online_card_fee_percent,f.card_fee_percent,0) onlinep,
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
                     +floor(coalesce((select t from g where m='cartao_online'),0)*(select onlinep from r)/100.0)::bigint
                     +floor(coalesce((select t from g where m='pix'),0)*(select pixp from r)/100.0)::bigint,
  'platform_fee_cents',floor(coalesce((select t from g where m='ifood'),0)*(select ifoodp from r)/100.0)::bigint
                     +coalesce(floor(coalesce((select t from g where m='99food'),0)*(select food99p from r)/100.0)::bigint,0))
$$;
revoke all on function public.finance_sales(uuid,date,date) from public,anon,authenticated;
