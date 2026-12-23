-- 030: Pix that confirms itself. The restaurant connects its own payment account (Mercado Pago today;
-- "provider" leaves room for the next one), each online Pix order gets its own charge and the order
-- leaves aguardando_pagamento when the provider says that charge was paid.
-- Spec: docs/superpowers/specs/2026-12-23-s-pix-automatico-design.md
--
-- * orders.pix_state is the single source of truth of an automatic Pix; null means the order has none
--   (cash, card, the fixed Pix key of 014, platform orders).
-- * order_payments keeps what only the server needs (the charge at the provider); payment_connections
--   keeps each restaurant's authorization, sealed by the server (src/lib/marketplaces/secret-box.ts).
--   Neither is readable by anon or authenticated. No CPF or bank data of the payer is stored.
-- * Every change of pix_state locks the order row first, then its order_payments row.
-- * Money never disappears from the screen: a payment that lands after the order was cancelled, or with
--   another amount, gets its own state for the restaurant to resolve.
--
-- Applied BY HAND on the production Supabase project (SQL editor), after 029. Re-runnable.

alter table public.orders add column if not exists pix_state text;
alter table public.orders drop constraint if exists orders_pix_state_check;
alter table public.orders add constraint orders_pix_state_check check (pix_state is null or pix_state in (
 'criando',            -- order saved, the charge does not exist yet
 'pendente',           -- charge on the customer's screen, waiting for the payment
 'manual',             -- the provider failed: the fixed key and the restaurant's click, as before
 'pago',               -- money in the restaurant's account
 'divergente',         -- paid, but another amount: not confirmed
 'pago_cancelado',     -- paid after the order was cancelled
 'cancelar',           -- order cancelled: the charge still has to be cancelled at the provider
 'cancelado',          -- charge closed without a payment
 'devolver',           -- order cancelled after the payment: the refund still has to be made
 'devolvido',          -- refunded
 'devolucao_recusada', -- the provider refused the refund
 'resolvido'           -- the team settled it with the customer outside the system
));
-- What the server still has to do or check, and the money the restaurant still has to settle.
create index if not exists orders_pix_open on public.orders(restaurant_id)
 where pix_state in ('criando','pendente','cancelar','devolver','pago_cancelado','devolucao_recusada');

create table if not exists public.payment_connections (
 restaurant_id uuid primary key references public.restaurants(id) on delete cascade,
 provider text not null check (provider in ('mercadopago')),
 -- The seller at the provider. Restaurants of one owner may share it: the tokens belong to the account
 -- (sealed with the account as context) and are always written to every restaurant that uses it.
 account_id text not null check (account_id ~ '^[A-Za-z0-9_-]{1,64}$'),
 live_mode boolean not null,
 access_token text not null,
 access_expires_at timestamptz not null,
 refresh_token text not null,
 -- When to renew ahead of time (the refresh token is single use, so one renewal at a time: the lease).
 renew_after timestamptz not null,
 refreshing_until timestamptz,
 -- The provider refused the authorization: the owner has to connect again.
 broken_at timestamptz,
 connected_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
create index if not exists payment_connections_account on public.payment_connections(provider,account_id);

-- A connection in progress: the owner left for the provider's page and has not come back yet.
create table if not exists public.payment_connect_states (
 state_hash text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade,
 provider text not null check (provider in ('mercadopago')),
 verifier text not null,
 expires_at timestamptz not null
);

create table if not exists public.order_payments (
 order_id uuid primary key references public.orders(id) on delete cascade,
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 provider text not null check (provider in ('mercadopago')),
 account_id text not null,
 external_id text check (external_id ~ '^[A-Za-z0-9_-]{1,64}$'),
 amount_cents integer not null check (amount_cents > 0),
 qr_code text,
 expires_at timestamptz not null,
 paid_cents integer,
 paid_at timestamptz,
 refunded_at timestamptz,
 -- Part of the idempotency key: a call whose answer was lost is repeated with the same key (never a
 -- second charge or refund); a refused one, or a new refund request, gets a new key.
 key_round integer not null default 0,
 lease_until timestamptz,
 checked_at timestamptz,
 attempts integer not null default 0,
 last_error text,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 unique (provider,external_id)
);

do $$ declare t text; begin
 foreach t in array array['payment_connections','payment_connect_states','order_payments'] loop
  execute format('alter table public.%I enable row level security', t);
  execute format('revoke all on public.%I from public, anon, authenticated', t);
 end loop;
 -- The customer's screen reads its charge directly; the rest goes through the functions below.
 execute 'grant select on public.order_payments to service_role';
end $$;

-- ---------------------------------------------------------------------------
-- (1) Connection
-- ---------------------------------------------------------------------------

-- Charges the provider still has to settle with the current account. Older ones no longer hold the
-- owner back (an authorization that never came back would block them forever).
create or replace function public.payments_open(p_restaurant uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select exists(select 1 from orders where restaurant_id=p_restaurant
  and pix_state in ('criando','pendente','cancelar','devolver') and created_at>now()-interval '2 hours')
$$;

create or replace function public.start_payment_connect(p_restaurant uuid,p_user uuid,p_provider text,p_state_hash text,p_verifier text,p_expires timestamptz) returns void
language plpgsql security definer set search_path=public as $$
begin
 delete from payment_connect_states where restaurant_id=p_restaurant or expires_at<now();
 insert into payment_connect_states(state_hash,restaurant_id,user_id,provider,verifier,expires_at)
 values(p_state_hash,p_restaurant,p_user,p_provider,p_verifier,p_expires);
end $$;

-- Single use, and only for the user who started it.
create or replace function public.take_payment_connect(p_state_hash text,p_user uuid) returns setof public.payment_connect_states
language sql security definer set search_path=public as $$
 delete from payment_connect_states where state_hash=p_state_hash and user_id=p_user and expires_at>now() returning *
$$;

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
end $$;

-- Owner only. Charges in progress keep the connection until they are settled.
create or replace function public.disconnect_payments(p_restaurant uuid) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 perform 1 from payment_connections where restaurant_id=p_restaurant for update;
 if payments_open(p_restaurant) then raise exception 'PAYMENT_PENDING'; end if;
 delete from payment_connections where restaurant_id=p_restaurant;
 delete from payment_connect_states where restaurant_id=p_restaurant;
end $$;

-- What the screens may know: never the account or the tokens.
create or replace function public.payment_status(p_restaurant uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare c payment_connections;
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 select * into c from payment_connections where restaurant_id=p_restaurant;
 if not found then return jsonb_build_object('connected',false); end if;
 return jsonb_build_object('connected',true,'provider',c.provider,'live',c.live_mode,'broken',c.broken_at is not null,'connected_at',c.connected_at);
end $$;

create or replace function public.payment_account(p_provider text,p_account text) returns setof public.payment_connections
language sql stable security definer set search_path=public as $$
 select * from payment_connections where provider=p_provider and account_id=p_account order by broken_at nulls first,updated_at desc limit 1
$$;

-- One server renews an account's tokens at a time.
create or replace function public.claim_payment_account(p_provider text,p_account text,p_lease_seconds integer default 20) returns setof public.payment_connections
language sql security definer set search_path=public as $$
 update payment_connections set refreshing_until=now()+make_interval(secs=>greatest(coalesce(p_lease_seconds,20),1))
 where provider=p_provider and account_id=p_account and broken_at is null and (refreshing_until is null or refreshing_until<now())
 returning *
$$;

-- Only while the lease is held: a reconnection meanwhile wins.
create or replace function public.save_payment_tokens(p_provider text,p_account text,p_access text,p_access_expires timestamptz,p_refresh text,p_renew_after timestamptz) returns void
language sql security definer set search_path=public as $$
 update payment_connections set access_token=p_access,access_expires_at=p_access_expires,refresh_token=p_refresh,renew_after=p_renew_after,refreshing_until=null,updated_at=now()
 where provider=p_provider and account_id=p_account and refreshing_until is not null
$$;

create or replace function public.release_payment_account(p_provider text,p_account text,p_renew_after timestamptz default null) returns void
language sql security definer set search_path=public as $$
 update payment_connections set refreshing_until=null,renew_after=coalesce(p_renew_after,renew_after)
 where provider=p_provider and account_id=p_account
$$;

-- Only while the refused refresh token is still the stored one. Whether it was marked.
create or replace function public.break_payment_account(p_provider text,p_account text,p_refresh text) returns boolean
language plpgsql security definer set search_path=public as $$
begin
 update payment_connections set broken_at=now(),refreshing_until=null,updated_at=now()
 where provider=p_provider and account_id=p_account and refresh_token=p_refresh and broken_at is null;
 return found;
end $$;

create or replace function public.payment_accounts_to_renew(p_limit integer default 5) returns table(provider text,account_id text)
language sql stable security definer set search_path=public as $$
 select distinct c.provider,c.account_id from payment_connections c where c.broken_at is null and c.renew_after<now() limit greatest(coalesce(p_limit,5),1)
$$;

-- The menu offers "Pix pelo cardápio" with the fixed key or with a working connection (Profissional).
create or replace function public.restaurant_pix_enabled(p_restaurant uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select exists(select 1 from restaurant_pix where restaurant_id=p_restaurant)
  or (exists(select 1 from payment_connections where restaurant_id=p_restaurant and broken_at is null) and restaurant_plan(p_restaurant)='profissional')
$$;

-- ---------------------------------------------------------------------------
-- (2) Charges
-- ---------------------------------------------------------------------------

-- Closing an order settles its Pix in the same transaction, whoever closed it: an open charge has to be
-- cancelled and a received payment returned. The server does both, and retries (claim_order_payments).
create or replace function public.order_pix_on_close() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 if new.status in ('cancelado','recusado') and old.status is distinct from new.status then
  if new.pix_state in ('criando','pendente') then
   new.pix_state:='cancelar';
   update order_payments set attempts=0,checked_at=null,updated_at=now() where order_id=new.id;
  elsif new.pix_state in ('pago','divergente') then
   new.pix_state:='devolver';
   update order_payments set attempts=0,checked_at=null,key_round=key_round+1,updated_at=now() where order_id=new.id;
  end if;
 end if;
 return new;
end $$;
drop trigger if exists order_pix_on_close on public.orders;
create trigger order_pix_on_close before update of status on public.orders
 for each row when (new.pix_state is not null) execute function public.order_pix_on_close();

-- Takes the charges that need a call to the provider, one server at a time (lease). p_order: just that
-- one (p_min_age_seconds 0: now); p_restaurant: an open board; neither: every restaurant. A charge whose
-- last calls failed waits longer each time.
create or replace function public.claim_order_payments(p_limit integer,p_lease_seconds integer,p_min_age_seconds integer,p_restaurant uuid default null,p_order uuid default null)
returns table(order_id uuid,order_number bigint,restaurant_id uuid,provider text,account_id text,external_id text,amount_cents integer,expires_at timestamptz,key_round integer,attempts integer,pix_state text,order_status text)
language sql security definer set search_path=public as $$
 with due as (
  select p.order_id from order_payments p join orders o on o.id=p.order_id
  where o.pix_state in ('criando','pendente','cancelar','devolver')
   -- An unpaid charge is dropped after a week. A cancellation or a refund is owed however old the order
   -- is, until it has failed for about as long.
   and (o.pix_state in ('cancelar','devolver') or p.created_at>now()-interval '7 days') and p.attempts<200
   and (p_order is null or p.order_id=p_order)
   and (p_restaurant is null or p.restaurant_id=p_restaurant)
   and (p.lease_until is null or p.lease_until<now())
   and (p.checked_at is null or p.checked_at<=now()-make_interval(secs=>greatest(coalesce(p_min_age_seconds,0),
     case when p.attempts=0 or (p_order is not null and coalesce(p_min_age_seconds,0)=0) then 0
      -- Sooner while the customer is on the screen waiting for the code.
      when p_order is not null then least(120,case when o.pix_state='criando' then 5 else 15 end*p.attempts)
      else least(3600,(15*power(2,least(p.attempts,8)))::integer) end)))
  order by p.checked_at nulls first
  limit greatest(coalesce(p_limit,1),1)
  for update of p skip locked
 )
 update order_payments p set lease_until=now()+make_interval(secs=>greatest(coalesce(p_lease_seconds,30),1)),checked_at=now()
 from due,orders o where p.order_id=due.order_id and o.id=p.order_id
 returning p.order_id,o.number,p.restaurant_id,p.provider,p.account_id,p.external_id,p.amount_cents,p.expires_at,p.key_round,p.attempts,o.pix_state,o.status
$$;

-- The charge a notice talks about: by its id at the provider or, when the notice outran our own record
-- of the new charge, by the order it carries. Any state: a late payment still counts.
create or replace function public.find_order_payment(p_provider text,p_external_id text,p_order uuid default null)
returns table(order_id uuid,order_number bigint,restaurant_id uuid,provider text,account_id text,external_id text,amount_cents integer,expires_at timestamptz,key_round integer,attempts integer,pix_state text,order_status text)
language sql stable security definer set search_path=public as $$
 select p.order_id,o.number,p.restaurant_id,p.provider,p.account_id,p.external_id,p.amount_cents,p.expires_at,p.key_round,p.attempts,o.pix_state,o.status
 from order_payments p join orders o on o.id=p.order_id
 where p.provider=p_provider and (p.external_id=p_external_id or (p.order_id=p_order and p.external_id is null))
 limit 1
$$;

-- The provider created (or completed) the charge. Returns the resulting pix_state.
create or replace function public.record_order_charge(p_order uuid,p_external_id text,p_qr text) returns text
language plpgsql security definer set search_path=public as $$
declare state text;
begin
 select pix_state into state from orders where id=p_order for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 update order_payments set external_id=p_external_id,qr_code=coalesce(nullif(p_qr,''),qr_code),attempts=0,last_error=null,updated_at=now()
 where order_id=p_order and (external_id is null or external_id=p_external_id);
 if not found then raise exception 'STATE_CONFLICT'; end if;
 if state='criando' and nullif(p_qr,'') is not null then
  state:='pendente';
 elsif state='cancelado' and exists(select 1 from orders where id=p_order and status in ('cancelado','recusado')) then
  -- The order was cancelled while the charge was being created: it still has to be cancelled there.
  state:='cancelar';
 else
  return state;
 end if;
 update orders set pix_state=state where id=p_order;
 return state;
end $$;

-- A failed call: the charge stays as it is and is tried again later. p_refused: the provider answered no.
create or replace function public.fail_order_payment(p_order uuid,p_error text,p_refused boolean default false) returns integer
language sql security definer set search_path=public as $$
 update order_payments set attempts=attempts+1,key_round=key_round+(case when p_refused then 1 else 0 end),last_error=left(p_error,80),lease_until=null,updated_at=now()
 where order_id=p_order returning attempts
$$;

create or replace function public.release_order_payment(p_order uuid) returns void
language sql security definer set search_path=public as $$
 update order_payments set attempts=0,last_error=null,lease_until=null where order_id=p_order
$$;

-- The provider says the charge was paid. Confirms the order once, only from aguardando_pagamento and
-- only with the exact amount; every other case is kept for the restaurant to see. A repeated notice
-- (or two at the same time: the order row is locked) changes nothing.
create or replace function public.settle_order_payment(p_order uuid,p_external_id text,p_paid_cents integer) returns text
language plpgsql security definer set search_path=public as $$
declare o orders; p order_payments;
begin
 select * into o from orders where id=p_order for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 select * into p from order_payments where order_id=p_order for update;
 if not found or p.external_id is distinct from p_external_id then raise exception 'NOT_FOUND'; end if;
 if o.pix_state not in ('criando','pendente','manual','cancelar','cancelado') then return 'repetido'; end if;
 update order_payments set paid_cents=p_paid_cents,paid_at=now(),attempts=0,last_error=null,updated_at=now() where order_id=p_order;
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

-- Nobody will pay this charge any more (expired, cancelled or refused at the provider). An order still
-- waiting for it is cancelled with p_reason; one the restaurant already confirmed by hand goes on.
create or replace function public.close_order_payment(p_order uuid,p_reason text) returns text
language plpgsql security definer set search_path=public as $$
declare o orders;
begin
 select * into o from orders where id=p_order for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 if o.pix_state not in ('criando','pendente','cancelar') then return 'repetido'; end if;
 if o.status='aguardando_pagamento' then
  perform apply_order_transition(o.restaurant_id,p_order,'aguardando_pagamento','cancelado',p_reason,null,null,null);
 end if;
 update orders set pix_state='cancelado' where id=p_order;
 return 'cancelado';
end $$;

-- The provider cannot create the charge: the order goes on with the restaurant's fixed key, confirmed by
-- hand. Never once a charge exists (the customer could pay both). Whether it switched.
create or replace function public.use_manual_pix(p_order uuid) returns boolean
language plpgsql security definer set search_path=public as $$
declare o orders;
begin
 select * into o from orders where id=p_order for update;
 if not found or o.pix_state is distinct from 'criando' or o.status<>'aguardando_pagamento'
  or exists(select 1 from order_payments where order_id=p_order and external_id is not null)
  or not exists(select 1 from restaurant_pix where restaurant_id=o.restaurant_id) then return false; end if;
 update orders set pix_state='manual' where id=p_order;
 return true;
end $$;

-- Result of a refund: made by us (from devolver) or by the restaurant in the provider's own app.
create or replace function public.finish_order_refund(p_order uuid,p_ok boolean,p_error text default null) returns text
language plpgsql security definer set search_path=public as $$
declare state text;
begin
 select pix_state into state from orders where id=p_order for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 if p_ok and state in ('pago','divergente','pago_cancelado','devolver','devolucao_recusada','resolvido') then
  update order_payments set refunded_at=now(),attempts=0,last_error=null,updated_at=now() where order_id=p_order;
  update orders set pix_state='devolvido' where id=p_order;
  return 'devolvido';
 elsif not p_ok and state='devolver' then
  update order_payments set last_error=left(p_error,80),updated_at=now() where order_id=p_order;
  update orders set pix_state='devolucao_recusada' where id=p_order;
  return 'devolucao_recusada';
 end if;
 return state;
end $$;

-- Money the board still has to settle: paid after the order was cancelled, or a refused refund.
-- p_refund: "Devolver Pix" (the server refunds it); otherwise "Já resolvi" (outside the system).
create or replace function public.resolve_order_pix(p_restaurant uuid,p_order uuid,p_refund boolean) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not is_member(p_restaurant) then raise exception 'FORBIDDEN'; end if;
 perform 1 from orders where id=p_order and restaurant_id=p_restaurant and pix_state in ('pago_cancelado','devolucao_recusada') for update;
 if not found then raise exception 'STALE_ORDER'; end if;
 if p_refund then
  update order_payments set attempts=0,checked_at=null,key_round=key_round+1,updated_at=now() where order_id=p_order;
 end if;
 update orders set pix_state=case when p_refund then 'devolver' else 'resolvido' end where id=p_order;
end $$;

do $$ declare f text; begin
 foreach f in array array[
  'payments_open(uuid)','start_payment_connect(uuid,uuid,text,text,text,timestamptz)','take_payment_connect(text,uuid)',
  'save_payment_connection(uuid,text,text,boolean,text,timestamptz,text,timestamptz)','payment_account(text,text)',
  'claim_payment_account(text,text,integer)','save_payment_tokens(text,text,text,timestamptz,text,timestamptz)',
  'release_payment_account(text,text,timestamptz)','break_payment_account(text,text,text)','payment_accounts_to_renew(integer)',
  'claim_order_payments(integer,integer,integer,uuid,uuid)','find_order_payment(text,text,uuid)',
  'record_order_charge(uuid,text,text)','fail_order_payment(uuid,text,boolean)','release_order_payment(uuid)',
  'settle_order_payment(uuid,text,integer)','close_order_payment(uuid,text)','use_manual_pix(uuid)',
  'finish_order_refund(uuid,boolean,text)'] loop
  execute format('revoke all on function public.%s from public, anon, authenticated', f);
  execute format('grant execute on function public.%s to service_role', f);
 end loop;
 foreach f in array array['disconnect_payments(uuid)','payment_status(uuid)','resolve_order_pix(uuid,uuid,boolean)'] loop
  execute format('revoke all on function public.%s from public, anon', f);
  execute format('grant execute on function public.%s to authenticated', f);
 end loop;
 execute 'revoke all on function public.order_pix_on_close() from public, anon, authenticated';
end $$;

-- ---------------------------------------------------------------------------
-- (3) New orders: as in 022, plus the automatic Pix (auto_pix, pix_state, order_payments, pix_auto).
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
  if payment is null or payment not in ('dinheiro','cartao','pix') then raise exception 'INVALID_PAYMENT'; end if;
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
 -- A working connection (Profissional) charges by itself; without one, the fixed key and the click.
 if kind<>'mesa' and payment='pix' and restaurant_plan(p_restaurant)='profissional' then
  select * into auto_pix from payment_connections where restaurant_id=p_restaurant and broken_at is null for share;
 end if;
 initial:=case
  when kind<>'mesa' and payment='pix' and (auto_pix.restaurant_id is not null or exists(select 1 from restaurant_pix where restaurant_id=p_restaurant)) then 'aguardando_pagamento'
  when kind='mesa' or rest.auto_accept_orders then 'recebido'
  else 'aguardando_aceite' end;
 insert into orders(restaurant_id,guest_session_id,table_id,customer_name,customer_phone,total_cents,idempotency_key,payload_hash,status,fulfillment,delivery_fee_cents,payment_method,change_for_cents,estimate_minutes,coupon_code,discount_cents,origin,pix_state)
 values(p_restaurant,guest.id,case when kind='mesa' then (p_payload->>'table_id')::uuid end,trim(coalesce(p_payload->>'name','')),coalesce(p_payload->>'phone',''),total,p_key,fingerprint,initial,kind,fee,payment,change_for,
  case when kind='entrega' and initial='recebido' then least(zone.estimate_minutes,180) end,coupon,discount,origin_slug,case when auto_pix.restaurant_id is not null then 'criando' end) returning * into created;
 if auto_pix.restaurant_id is not null then
  insert into order_payments(order_id,restaurant_id,provider,account_id,amount_cents,expires_at)
  values(created.id,p_restaurant,auto_pix.provider,auto_pix.account_id,total,now()+interval '30 minutes');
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
-- (4) An order still waiting for its Pix is not a sale yet: as in 024 and 019, plus aguardando_pagamento
-- left out of the customer's orders and spending and of the coupon uses.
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
    where restaurant_id = p_restaurant and channel = 'propria' and status not in ('recusado','cancelado','aguardando_pagamento') and customer_phone <> ''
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
            where o.restaurant_id = p_restaurant and o.customer_phone = ph and o.channel = 'propria' and o.status not in ('recusado','cancelado','aguardando_pagamento')
            group by i.product_name order by q desc, i.product_name limit 3) f), '[]'::jsonb),
    'fulfillment_mix', (select jsonb_build_object(
        'mesa', count(*) filter (where fulfillment = 'mesa'),
        'retirada', count(*) filter (where fulfillment = 'retirada'),
        'entrega', count(*) filter (where fulfillment = 'entrega'))
      from orders where restaurant_id = p_restaurant and customer_phone = ph and channel = 'propria' and status not in ('recusado','cancelado','aguardando_pagamento')),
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

create or replace function public.coupon_stats(p_restaurant uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 return coalesce((select jsonb_object_agg(coupon_code,jsonb_build_object('uses',n,'discount_cents',d))
  from (select coupon_code,count(*)::int n,sum(discount_cents)::bigint d from orders
        where restaurant_id=p_restaurant and coupon_code is not null and status not in ('recusado','cancelado','aguardando_pagamento') group by coupon_code) s),'{}'::jsonb);
end $$;
revoke all on function public.coupon_stats(uuid) from public,anon;
grant execute on function public.coupon_stats(uuid) to authenticated;
