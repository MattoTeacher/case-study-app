-- =====================================================================
-- Case File: rename "DM" to "Host" in chat names and messages.
-- Run once in Supabase: SQL Editor -> New query -> Run.
-- (Fresh installs don't need this: schema.sql already includes it.)
-- =====================================================================

create or replace function public.chat_set_name() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.user_id    := auth.uid();
  new.created_at := now();
  if exists (select 1 from public.games where id = new.game_id and dm_id = auth.uid()) then
    new.name := 'Host';
  else
    select name into new.name from public.players
     where game_id = new.game_id and user_id = auth.uid();
  end if;
  new.name := coalesce(new.name, 'Someone');
  return new;
end; $$;

create or replace function public.create_game(
  p_model     text,
  p_reasoning text default 'none',
  p_target    int  default 10,
  p_settings  jsonb default '{}'::jsonb
) returns public.games
language plpgsql security definer set search_path = public as $$
declare
  letters text := 'ABCDEFGHJKMNPQRSTUVWXYZ';   -- no I, L, O (easy to misread)
  digits  text := '23456789';                  -- no 0 or 1
  c text;
  g public.games;
  i int;
begin
  if not public.is_dm() then
    raise exception 'Only hosts can create games';
  end if;
  loop
    c := '';
    for i in 1..3 loop
      c := c || substr(letters, 1 + floor(random() * length(letters))::int, 1);
    end loop;
    c := c || '-';
    for i in 1..3 loop
      c := c || substr(digits, 1 + floor(random() * length(digits))::int, 1);
    end loop;
    begin
      insert into public.games (code, dm_id, model, reasoning, target_turns, settings)
      values (c, auth.uid(), p_model, coalesce(p_reasoning, 'none'),
              coalesce(p_target, 10), coalesce(p_settings, '{}'::jsonb))
      returning * into g;
      insert into public.game_secrets (game_id) values (g.id);
      return g;
    exception when unique_violation then
      -- code already taken: loop round and try another
    end;
  end loop;
end; $$;

create or replace function public.clear_board(g uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_game_dm(g) then raise exception 'Only the host can clear the board'; end if;
  delete from public.board_strokes where game_id = g;
end; $$;
