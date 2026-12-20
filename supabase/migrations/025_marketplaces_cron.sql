-- Supabase Cron for the marketplace reconcile route (iFood / 99Food).
--
-- Applied BY HAND on the production Supabase project (SQL editor), NOT part of
-- scripts/lib/test-db.mjs MIGRATIONS: the PGlite test database has no
-- pg_cron, pg_net or vault. Never put a literal secret in this file.
--
-- Manual steps, in this order (see docs/piloto.md):
--   1. Enable the extensions (Dashboard > Database > Extensions, or):
--        create extension if not exists pg_cron;
--        create extension if not exists pg_net;
--   2. Create the Vault secret with the SAME value as CRON_SECRET on Vercel.
--      Replace the placeholder in the SQL editor only; do not save it anywhere:
--        select vault.create_secret('<valor-do-CRON_SECRET>', 'cron_secret');
--   3. Run this file. It is re-runnable: it unschedules the job first.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Re-runnable: drop any previous job with the same name.
select cron.unschedule(jobid) from cron.job where jobname = 'marketplaces-reconcile';

-- Every minute. The Bearer token is read from the Vault at each run. The 55 s timeout is longer
-- than the route's 45 s work budget (the route's maxDuration is 60 s), so a slow run is not cut off.
select cron.schedule(
  'marketplaces-reconcile',
  '* * * * *',
  $job$
  select net.http_post(
    url := 'https://fomeplay.com.br/api/cron/marketplaces-reconcile',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret' limit 1)
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
  $job$
);
