-- "Conectar iFood": the restaurant authorizes the Fome Play distributed app itself, in the iFood
-- Partner Portal (userCode -> authorizationCode), with no request from our side. Its tokens are
-- kept per restaurant, sealed by the server (AES-256-GCM, key derived from
-- IFOOD_CONNECT_CLIENT_SECRET, src/lib/marketplaces/secret-box.ts): the database alone never
-- yields a usable token. Both tables are service role only.

create table public.marketplace_credentials (
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 channel text not null check (channel='ifood'),
 access_token text not null,
 access_expires_at timestamptz not null,
 refresh_token text not null,
 -- Lease of the instance refreshing the token: refresh tokens may rotate, so one refresh at a time.
 refreshing_until timestamptz,
 -- Set when the platform refused the refresh token: the restaurant has to connect again.
 broken_at timestamptz,
 connected_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 primary key (restaurant_id,channel)
);

-- The verifier of a connection in progress (iFood authorizationCodeVerifier, valid 10 minutes).
create table public.marketplace_connect_codes (
 restaurant_id uuid not null references public.restaurants(id) on delete cascade,
 channel text not null check (channel='ifood'),
 verifier text not null,
 expires_at timestamptz not null,
 created_at timestamptz not null default now(),
 primary key (restaurant_id,channel)
);

do $$ declare t text; begin
 foreach t in array array['marketplace_credentials','marketplace_connect_codes'] loop
  execute format('alter table public.%I enable row level security', t);
  execute format('revoke all on public.%I from public, anon, authenticated', t);
 end loop;
end $$;

-- One instance refreshes a restaurant's token at a time: the claim succeeds when no lease is
-- running and the connection is not broken, and returns the row (sealed tokens) to refresh.
create or replace function public.marketplace_claim_credentials(p_restaurant uuid,p_channel text,p_lease_seconds integer default 20)
returns setof public.marketplace_credentials
language sql security definer set search_path=public as $$
 update marketplace_credentials set refreshing_until=now()+make_interval(secs=>greatest(coalesce(p_lease_seconds,20),1))
 where restaurant_id=p_restaurant and channel=p_channel and broken_at is null
  and (refreshing_until is null or refreshing_until<now())
 returning *
$$;
revoke all on function public.marketplace_claim_credentials(uuid,text,integer) from public, anon, authenticated;
grant execute on function public.marketplace_claim_credentials(uuid,text,integer) to service_role;

-- As in 024, plus: the restaurant's iFood authorization and any connection in progress go with the
-- link (the owner can also revoke the app in the iFood portal). A restaurant that connected but has
-- not picked its store yet has no link row: unlinking still clears the connection.
create or replace function public.unlink_marketplace(p_restaurant uuid,p_channel text) returns void
language plpgsql security definer set search_path=public as $$
declare v_links integer; v_connections integer;
begin
 if not is_member(p_restaurant,true) then raise exception 'FORBIDDEN'; end if;
 update marketplace_links set status='desvinculado',reconciling_until=null where restaurant_id=p_restaurant and channel=p_channel;
 get diagnostics v_links=row_count;
 delete from marketplace_credentials where restaurant_id=p_restaurant and channel=p_channel;
 get diagnostics v_connections=row_count;
 delete from marketplace_connect_codes where restaurant_id=p_restaurant and channel=p_channel;
 if v_links=0 and v_connections=0 then raise exception 'NOT_FOUND'; end if;
end $$;

-- As in 026, plus the order's restaurant: its iFood calls use that restaurant's authorization.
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
 return jsonb_build_object('channel',v_ord.channel,'external_id',v_ord.external_id,'restaurant_id',v_ord.restaurant_id,
  'required',v_ord.channel<>'propria' and v_ord.delivery_code_required and v_ord.external_logistics is not true);
end $$;
