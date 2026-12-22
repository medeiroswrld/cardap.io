-- Conectar iFood, events by polling. iFood offers the webhook to centralized apps only, so the
-- distributed app (Conectar iFood) gets a connected restaurant's events by polling them with the
-- restaurant's own token. The polling also keeps the store online in iFood (presence): iFood wants
-- it every 30 seconds, and the store goes offline when it stops.
--
-- Supabase Cron (029, applied by hand) calls /api/cron/marketplaces-poll every 30 s. Each call
-- claims the connected restaurants due here and runs their reconcile (poll, process, ack, link
-- status). The claim runs once per restaurant every 20 s at most, whatever overlaps, and its run
-- refreshes last_reconciled_at, so the 5-minute reconcile (board, 1-minute cron) leaves these
-- restaurants to it. If the 30-second job stops, that 5-minute reconcile takes over again.

alter table public.marketplace_credentials add column if not exists polled_at timestamptz;

-- Connected restaurants (iFood authorization not refused, an iFood link not unlinked) not polled in
-- the last 20 seconds, least recently polled first, up to p_limit. Each row is locked (skip locked),
-- so two runs never claim the same restaurant.
create or replace function public.marketplace_claim_polls(p_limit integer) returns setof uuid
language sql security definer set search_path=public as $$
 update marketplace_credentials c set polled_at=now()
 where (c.restaurant_id,c.channel) in (
  select x.restaurant_id,x.channel from marketplace_credentials x
  where x.channel='ifood' and x.broken_at is null
   and (x.polled_at is null or x.polled_at<=now()-interval '20 seconds')
   and exists(select 1 from marketplace_links l where l.restaurant_id=x.restaurant_id and l.channel='ifood' and l.status<>'desvinculado')
  order by x.polled_at nulls first
  limit greatest(coalesce(p_limit,0),0)
  for update skip locked)
 returning c.restaurant_id
$$;
revoke all on function public.marketplace_claim_polls(integer) from public, anon, authenticated;
grant execute on function public.marketplace_claim_polls(integer) to service_role;
