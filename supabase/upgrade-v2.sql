-- =====================================================================
-- Case File: upgrade an existing version 1 database to version 2.
-- Run once in Supabase: SQL Editor -> New query -> paste -> Run.
-- (Fresh installs don't need this: schema.sql already includes it.)
-- =====================================================================

-- Somewhere to keep each game's randomly picked premise.
alter table public.game_secrets add column if not exists premise jsonb;

-- Let a game's DM read its premise and hidden plan (never the players).
-- The DM console keeps the plan hidden until the DM chooses to reveal it.
grant select (game_id, premise, secret, updated_at) on public.game_secrets to authenticated;

drop policy if exists secrets_dm_read on public.game_secrets;
create policy secrets_dm_read on public.game_secrets
  for select to authenticated
  using (exists (select 1 from public.games g where g.id = game_id and g.dm_id = auth.uid()));
