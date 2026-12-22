-- Supabase Cron for Conectar iFood polling (028): every 30 seconds.
--
-- Applied BY HAND on the production Supabase project (SQL editor), after 027 and 028, like 025:
-- NOT part of scripts/lib/test-db.mjs MIGRATIONS (the PGlite test database has no pg_cron, pg_net
-- or vault). It uses the Vault secret 'cron_secret' that 025 already reads. Never put a literal
-- secret in this file. Re-runnable: it unschedules the job first.
--
-- Sub-minute schedules ('30 seconds') need pg_cron 1.5 or later, which Supabase has. The request
-- is only made while a restaurant is connected (a refused authorization does not count), so with
-- nobody connected the job costs no call to Vercel.

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule(jobid) from cron.job where jobname = 'marketplaces-poll';

-- The 25 s timeout is longer than the route's 20 s work budget (its maxDuration is 30 s).
select cron.schedule(
  'marketplaces-poll',
  '30 seconds',
  $job$
  select net.http_post(
    url := 'https://fomeplay.com.br/api/cron/marketplaces-poll',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret' limit 1)
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 25000
  )
  where exists (
    select 1 from public.marketplace_credentials c
    join public.marketplace_links l on l.restaurant_id = c.restaurant_id and l.channel = c.channel and l.status <> 'desvinculado'
    where c.broken_at is null
  );
  $job$
);
