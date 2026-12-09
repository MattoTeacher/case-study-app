-- =====================================================================
-- Case File: add the case board (shared whiteboard) to an existing
-- version 2 database. Run once in Supabase: SQL Editor -> New query -> Run.
-- (Fresh installs don't need this: schema.sql already includes it.)
-- =====================================================================
-- ---------------------------------------------------------------------
-- Case board (shared whiteboard)
-- Live cursors and in-progress strokes travel over Realtime broadcast and
-- are never stored. Finished strokes are saved here so late joiners and
-- refreshed pages see the board as it is.
-- ---------------------------------------------------------------------
alter table public.games add column if not exists board_locked boolean not null default false;
grant update (board_locked) on public.games to authenticated;

create table if not exists public.board_strokes (
  id         uuid primary key,                       -- made by the browser
  game_id    uuid not null references public.games(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  color      text not null check (color ~ '^#[0-9a-fA-F]{6}$'),
  width      real not null check (width between 1 and 40),
  -- flat list of x,y pairs, each between 0 and 1 (fractions of the board)
  points     jsonb not null check (jsonb_typeof(points) = 'array'
                                   and jsonb_array_length(points) between 2 and 8000),
  created_at timestamptz not null default now()
);
create index if not exists board_strokes_game on public.board_strokes (game_id, created_at);

-- Is the board open for drawing? (not locked, game not finished)
create or replace function public.board_open(g uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.games where id = g and not board_locked and status <> 'ended');
$$;

create or replace function public.is_game_dm(g uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.games where id = g and dm_id = auth.uid());
$$;

-- Always stamp the artist on the server.
create or replace function public.stroke_stamp() returns trigger
language plpgsql as $$
begin
  new.user_id := auth.uid();
  new.created_at := now();
  return new;
end; $$;

drop trigger if exists stroke_stamp on public.board_strokes;
create trigger stroke_stamp before insert on public.board_strokes
for each row execute function public.stroke_stamp();

-- The DM wipes the whole board.
create or replace function public.clear_board(g uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_game_dm(g) then raise exception 'Only the host can clear the board'; end if;
  delete from public.board_strokes where game_id = g;
end; $$;
revoke all on function public.clear_board(uuid) from public, anon;
grant execute on function public.clear_board(uuid) to authenticated;

alter table public.board_strokes enable row level security;
revoke all on public.board_strokes from anon, authenticated;
grant select, insert, delete on public.board_strokes to authenticated;

drop policy if exists strokes_read on public.board_strokes;
create policy strokes_read on public.board_strokes
  for select to authenticated using (public.is_game_member(game_id));

drop policy if exists strokes_draw on public.board_strokes;
create policy strokes_draw on public.board_strokes
  for insert to authenticated
  with check (user_id = auth.uid() and public.is_game_member(game_id)
              and (public.board_open(game_id) or public.is_game_dm(game_id)));

-- Like a real whiteboard, anyone at the table can rub anything out,
-- unless the DM has locked the board.
drop policy if exists strokes_erase on public.board_strokes;
create policy strokes_erase on public.board_strokes
  for delete to authenticated
  using (public.is_game_member(game_id)
         and (public.board_open(game_id) or public.is_game_dm(game_id)));
