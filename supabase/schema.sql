-- =====================================================================
-- Group Mystery Game — database setup (version 1)
-- Paste this whole file into Supabase: SQL Editor -> New query -> Run.
-- Safe to run once on a fresh project.
-- =====================================================================


-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

-- People allowed to run games (hosts). You add yourself after setup.
-- (The table is called dms for historical reasons: DM = host.)
create table public.dms (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- One row per game session.
create table public.games (
  id           uuid primary key default gen_random_uuid(),
  code         text not null unique,                      -- join code, e.g. FOG-482
  dm_id        uuid not null references auth.users(id) on delete cascade,
  title        text,
  status       text not null default 'lobby'
               check (status in ('lobby', 'thinking', 'voting', 'ended')),
  -- Only the university-hosted (free) models are allowed. The relay checks this too.
  model        text not null default 'Qwen/Qwen3.5-397B-A17B-FP8'
               check (model in (
                 'Qwen/Qwen3.5-397B-A17B-FP8',
                 'mistralai/Mistral-Small-4-119B-2603',
                 'meta-llama/Llama-3.3-70B-Instruct')),
  reasoning    text not null default 'none' check (reasoning in ('none', 'high')),
  target_turns int  not null default 10 check (target_turns between 4 and 30),
  -- Reserved for future customisation (theme, topics, tone, audience...).
  -- Version 1 leaves this empty and the storyteller invents everything.
  settings     jsonb not null default '{}'::jsonb,
  current_turn int  not null default 0,
  allow_join   boolean not null default true,
  last_error   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- The hidden premise, the mystery plan and the conversation with the model.
-- Only the relay writes it. The game's DM may read the premise and plan
-- (the console hides them until asked). Players can never read it.
create table public.game_secrets (
  game_id    uuid primary key references public.games(id) on delete cascade,
  premise    jsonb,
  secret     text,
  history    jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

create table public.players (
  game_id   uuid not null references public.games(id) on delete cascade,
  user_id   uuid not null references auth.users(id) on delete cascade,
  name      text not null check (char_length(name) between 1 and 30),
  joined_at timestamptz not null default now(),
  primary key (game_id, user_id)
);

-- Each scene the storyteller writes.
create table public.turns (
  id            bigint generated always as identity primary key,
  game_id       uuid not null references public.games(id) on delete cascade,
  turn_no       int  not null,
  narration     text not null,
  options       jsonb not null default '[]'::jsonb,
  chosen        text,                       -- what the group ended up doing
  chosen_custom boolean not null default false,  -- true if the DM typed "Other"
  is_final      boolean not null default false,
  created_at    timestamptz not null default now(),
  unique (game_id, turn_no)
);

create table public.votes (
  game_id      uuid not null references public.games(id) on delete cascade,
  turn_no      int  not null,
  user_id      uuid not null references auth.users(id) on delete cascade,
  option_index int  not null check (option_index between 0 and 3),
  updated_at   timestamptz not null default now(),
  primary key (game_id, turn_no, user_id)
);

create table public.chat (
  id         bigint generated always as identity primary key,
  game_id    uuid not null references public.games(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  name       text not null default '',
  body       text not null check (char_length(body) between 1 and 500),
  created_at timestamptz not null default now()
);
create index chat_game_time on public.chat (game_id, created_at);

-- ---------------------------------------------------------------------
-- Helper functions
-- ---------------------------------------------------------------------

create or replace function public.is_dm() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.dms where user_id = auth.uid());
$$;

create or replace function public.is_game_member(g uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.games   where id = g and dm_id = auth.uid())
      or exists (select 1 from public.players where game_id = g and user_id = auth.uid());
$$;

create or replace function public.can_vote(g uuid, t int) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.games
                  where id = g and status = 'voting' and current_turn = t)
     and exists (select 1 from public.players
                  where game_id = g and user_id = auth.uid());
$$;

-- Keep games.updated_at fresh (used to spot a stuck "thinking" state).
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end; $$;

create trigger games_touch before update on public.games
for each row execute function public.touch_updated_at();

-- Chat: stamp the sender's id and display name on the server so nobody
-- can post as someone else.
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

create trigger chat_set_name before insert on public.chat
for each row execute function public.chat_set_name();

-- Votes: always stamp the voter and time on the server.
create or replace function public.vote_stamp() returns trigger
language plpgsql as $$
begin
  new.user_id    := auth.uid();
  new.updated_at := now();
  return new;
end; $$;

create trigger vote_stamp before insert or update on public.votes
for each row execute function public.vote_stamp();

-- ---------------------------------------------------------------------
-- Actions the pages call
-- ---------------------------------------------------------------------

-- A DM creates a game and gets a fresh join code like "FOG-482".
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

-- A player joins with a name and code. Codes are matched ignoring case,
-- spaces and dashes, so "fog482" finds "FOG-482".
create or replace function public.join_game(p_code text, p_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  g public.games;
  clean_name text := left(btrim(coalesce(p_name, '')), 30);
  clean_code text := regexp_replace(upper(coalesce(p_code, '')), '[^A-Z0-9]', '', 'g');
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  if clean_name = '' then
    raise exception 'Please enter a name';
  end if;
  select * into g from public.games
   where regexp_replace(code, '[^A-Z0-9]', '', 'g') = clean_code;
  if not found then
    raise exception 'No game found with that code';
  end if;
  if g.status = 'ended' then
    raise exception 'That game has finished';
  end if;
  if not g.allow_join and not exists (
       select 1 from public.players where game_id = g.id and user_id = auth.uid()) then
    raise exception 'This game is not accepting new players';
  end if;
  insert into public.players (game_id, user_id, name)
  values (g.id, auth.uid(), clean_name)
  on conflict (game_id, user_id) do update set name = excluded.name;
  return g.id;
end; $$;

revoke all on function public.create_game(text, text, int, jsonb) from public, anon;
revoke all on function public.join_game(text, text)               from public, anon;
grant execute on function public.create_game(text, text, int, jsonb) to authenticated;
grant execute on function public.join_game(text, text)               to authenticated;

-- ---------------------------------------------------------------------
-- Table permissions (explicit, so this works whether or not the project
-- was created with "Grant API access to new tables automatically")
-- Players sign in anonymously, which still counts as "authenticated".
-- ---------------------------------------------------------------------
grant usage on schema public to anon, authenticated;
revoke all on public.dms, public.games, public.game_secrets, public.players,
              public.turns, public.votes, public.chat from anon;
grant select                 on public.dms, public.games, public.players, public.turns to authenticated;
grant select, insert, update on public.votes to authenticated;
grant select, insert         on public.chat  to authenticated;

-- ---------------------------------------------------------------------
-- Access rules (row level security)
-- ---------------------------------------------------------------------

alter table public.dms          enable row level security;
alter table public.games        enable row level security;
alter table public.game_secrets enable row level security;   -- DM-only read, below
alter table public.players      enable row level security;
alter table public.turns        enable row level security;
alter table public.votes        enable row level security;
alter table public.chat         enable row level security;

-- dms: you can see whether you yourself are a DM
create policy dms_self_read on public.dms
  for select to authenticated using (user_id = auth.uid());

-- games: members read; the DM may only change a few columns (below)
create policy games_member_read on public.games
  for select to authenticated using (public.is_game_member(id));
create policy games_dm_update on public.games
  for update to authenticated
  using (dm_id = auth.uid()) with check (dm_id = auth.uid());

revoke insert, update, delete on public.games from anon, authenticated;
grant update (status, allow_join, last_error) on public.games to authenticated;

-- players: members can see who's in the game (joining goes through join_game)
create policy players_member_read on public.players
  for select to authenticated using (public.is_game_member(game_id));
revoke insert, update, delete on public.players from anon, authenticated;

-- turns: members read; only the relay writes
create policy turns_member_read on public.turns
  for select to authenticated using (public.is_game_member(game_id));
revoke insert, update, delete on public.turns from anon, authenticated;

-- votes: members read all votes; players cast/change their own while voting is open
create policy votes_member_read on public.votes
  for select to authenticated using (public.is_game_member(game_id));
create policy votes_insert_own on public.votes
  for insert to authenticated
  with check (user_id = auth.uid() and public.can_vote(game_id, turn_no));
create policy votes_update_own on public.votes
  for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.can_vote(game_id, turn_no));

-- chat: members read and post
create policy chat_member_read on public.chat
  for select to authenticated using (public.is_game_member(game_id));
create policy chat_member_post on public.chat
  for insert to authenticated
  with check (user_id = auth.uid() and public.is_game_member(game_id));
revoke update, delete on public.chat from anon, authenticated;

-- game_secrets: nothing for players; the game's DM may read premise + plan only
revoke all on public.game_secrets from anon, authenticated;
grant select (game_id, premise, secret, updated_at) on public.game_secrets to authenticated;
create policy secrets_dm_read on public.game_secrets
  for select to authenticated
  using (exists (select 1 from public.games g where g.id = game_id and g.dm_id = auth.uid()));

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

-- ---------------------------------------------------------------------
-- Live updates
-- ---------------------------------------------------------------------
alter publication supabase_realtime
  add table public.games, public.players, public.turns, public.votes, public.chat;

-- ---------------------------------------------------------------------
-- Housekeeping you can run any time (not run automatically):
--   delete from public.games where created_at < now() - interval '30 days';
-- Deleting a game removes its players, scenes, votes, chat and secret.
-- ---------------------------------------------------------------------

-- =====================================================================
-- Version 2.1 additions
-- =====================================================================

-- ---------- new columns ----------
alter table public.games   add column if not exists host_name       text check (host_name is null or char_length(host_name) <= 30);
alter table public.games   add column if not exists votes_anonymous boolean not null default true;
alter table public.games   add column if not exists vote_rev        int     not null default 0;
alter table public.turns   add column if not exists hidden          boolean not null default false;
alter table public.players add column if not exists muted           boolean not null default false;
alter table public.players add column if not exists board_blocked   boolean not null default false;

grant update (host_name, votes_anonymous) on public.games to authenticated;

-- ---------- helper ----------
create or replace function public.is_game_dm(g uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.games where id = g and dm_id = auth.uid());
$$;

-- Nudge every open screen to refresh (games changes are broadcast live).
create or replace function public.bump_game(g uuid) returns void
language sql security definer set search_path = public as $$
  update public.games set vote_rev = vote_rev + 1 where id = g;
$$;
revoke all on function public.bump_game(uuid) from public, anon, authenticated;

-- ---------- hidden scenes (scene 1 is prepared before people arrive) ----------
drop policy if exists turns_member_read on public.turns;
create policy turns_member_read on public.turns
  for select to authenticated
  using (public.is_game_dm(game_id) or (public.is_game_member(game_id) and not hidden));

create or replace function public.reveal_turn(g uuid, t int) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_game_dm(g) then raise exception 'Only the host can reveal a scene'; end if;
  update public.turns set hidden = false where game_id = g and turn_no = t;
  perform public.bump_game(g);
end; $$;
revoke all on function public.reveal_turn(uuid, int) from public, anon;
grant execute on function public.reveal_turn(uuid, int) to authenticated;

create or replace function public.can_vote(g uuid, t int) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.games where id = g and status = 'voting' and current_turn = t)
     and exists (select 1 from public.turns where game_id = g and turn_no = t and not hidden)
     and exists (select 1 from public.players where game_id = g and user_id = auth.uid());
$$;

-- ---------- anonymous voting ----------
-- Participants see their own vote, and everyone's only when the host has
-- turned anonymous voting off. The host always sees everyone's.
drop policy if exists votes_member_read on public.votes;
create policy votes_member_read on public.votes
  for select to authenticated
  using (public.is_game_dm(game_id)
         or user_id = auth.uid()
         or (public.is_game_member(game_id)
             and exists (select 1 from public.games g where g.id = game_id and not g.votes_anonymous)));

-- Counts only (no names), for participants when voting is anonymous.
create or replace function public.vote_tally(g uuid, t int)
returns table (option_index int, votes int)
language sql stable security definer set search_path = public as $$
  select v.option_index, count(*)::int
    from public.votes v
   where v.game_id = g and v.turn_no = t and public.is_game_member(g)
   group by v.option_index;
$$;
revoke all on function public.vote_tally(uuid, int) from public, anon;
grant execute on function public.vote_tally(uuid, int) to authenticated;

-- Any vote change nudges every screen, so anonymous counts stay live.
create or replace function public.votes_bump() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.bump_game(coalesce(new.game_id, old.game_id));
  return null;
end; $$;
drop trigger if exists votes_bump on public.votes;
create trigger votes_bump after insert or update or delete on public.votes
for each row execute function public.votes_bump();

-- ---------- host name in chat ----------
create or replace function public.chat_set_name() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.user_id    := auth.uid();
  new.created_at := now();
  if exists (select 1 from public.games where id = new.game_id and dm_id = auth.uid()) then
    select coalesce(nullif(btrim(host_name), ''), 'Host') into new.name from public.games where id = new.game_id;
  else
    select name into new.name from public.players
     where game_id = new.game_id and user_id = auth.uid();
  end if;
  new.name := coalesce(new.name, 'Someone');
  return new;
end; $$;

-- ---------- muting and board blocking ----------
drop policy if exists chat_member_post on public.chat;
create policy chat_member_post on public.chat
  for insert to authenticated
  with check (user_id = auth.uid() and public.is_game_member(game_id)
              and not exists (select 1 from public.players p
                               where p.game_id = chat.game_id and p.user_id = auth.uid() and p.muted));

create or replace function public.can_draw(g uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_game_dm(g)
      or (public.is_game_member(g) and public.board_open(g)
          and not exists (select 1 from public.players
                           where game_id = g and user_id = auth.uid() and board_blocked));
$$;

drop policy if exists strokes_draw on public.board_strokes;
create policy strokes_draw on public.board_strokes
  for insert to authenticated
  with check (user_id = auth.uid() and public.can_draw(game_id));

drop policy if exists strokes_erase on public.board_strokes;
create policy strokes_erase on public.board_strokes
  for delete to authenticated
  using (public.can_draw(game_id));

-- ---------- removing, blocking, leaving ----------
create table if not exists public.game_bans (
  game_id    uuid not null references public.games(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (game_id, user_id)
);
alter table public.game_bans enable row level security;
revoke all on public.game_bans from anon, authenticated;

create or replace function public.set_player_flags(g uuid, u uuid, p_muted boolean, p_board_blocked boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_game_dm(g) then raise exception 'Only the host can do that'; end if;
  update public.players set muted = p_muted, board_blocked = p_board_blocked
   where game_id = g and user_id = u;
end; $$;

create or replace function public.remove_player(g uuid, u uuid, p_block boolean) returns void
language plpgsql security definer set search_path = public as $$
declare t int;
begin
  if not public.is_game_dm(g) then raise exception 'Only the host can remove participants'; end if;
  select current_turn into t from public.games where id = g;
  delete from public.votes   where game_id = g and user_id = u and turn_no = t;
  delete from public.players where game_id = g and user_id = u;
  if p_block then
    insert into public.game_bans (game_id, user_id) values (g, u) on conflict do nothing;
  end if;
  perform public.bump_game(g);
end; $$;

create or replace function public.leave_game(g uuid) returns void
language plpgsql security definer set search_path = public as $$
declare t int;
begin
  select current_turn into t from public.games where id = g;
  delete from public.votes   where game_id = g and user_id = auth.uid() and turn_no = t;
  delete from public.players where game_id = g and user_id = auth.uid();
  perform public.bump_game(g);
end; $$;

revoke all on function public.set_player_flags(uuid, uuid, boolean, boolean) from public, anon;
revoke all on function public.remove_player(uuid, uuid, boolean) from public, anon;
revoke all on function public.leave_game(uuid) from public, anon;
grant execute on function public.set_player_flags(uuid, uuid, boolean, boolean) to authenticated;
grant execute on function public.remove_player(uuid, uuid, boolean) to authenticated;
grant execute on function public.leave_game(uuid) to authenticated;

-- Joining now checks blocks and duplicate names.
create or replace function public.join_game(p_code text, p_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  g public.games;
  clean_name text := left(btrim(coalesce(p_name, '')), 30);
  clean_code text := regexp_replace(upper(coalesce(p_code, '')), '[^A-Z0-9]', '', 'g');
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  if clean_name = '' then
    raise exception 'Please enter a name';
  end if;
  select * into g from public.games
   where regexp_replace(code, '[^A-Z0-9]', '', 'g') = clean_code;
  if not found then
    raise exception 'No game found with that code';
  end if;
  if g.status = 'ended' then
    raise exception 'That game has finished';
  end if;
  if exists (select 1 from public.game_bans where game_id = g.id and user_id = auth.uid()) then
    raise exception 'The host has removed you from this game';
  end if;
  if not g.allow_join and not exists (
       select 1 from public.players where game_id = g.id and user_id = auth.uid()) then
    raise exception 'This game is not accepting new participants';
  end if;
  if exists (select 1 from public.players
              where game_id = g.id and user_id <> auth.uid() and lower(name) = lower(clean_name))
     or lower(coalesce(g.host_name, '')) = lower(clean_name) then
    raise exception 'Someone in this game is already called "%". Try another name, such as "% 2".', clean_name, clean_name;
  end if;
  insert into public.players (game_id, user_id, name)
  values (g.id, auth.uid(), clean_name)
  on conflict (game_id, user_id) do update set name = excluded.name;
  perform public.bump_game(g.id);
  return g.id;
end; $$;
revoke all on function public.join_game(text, text) from public, anon;
grant execute on function public.join_game(text, text) to authenticated;

-- ---------- case reviews ----------
create table if not exists public.case_reviews (
  game_id    uuid primary key references public.games(id) on delete cascade,
  review     jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.case_reviews enable row level security;
revoke all on public.case_reviews from anon, authenticated;
grant select on public.case_reviews to authenticated;
drop policy if exists reviews_read on public.case_reviews;
create policy reviews_read on public.case_reviews
  for select to authenticated using (public.is_game_member(game_id));

-- ---------- timing / error log (host only) ----------
create table if not exists public.game_log (
  id         bigint generated always as identity primary key,
  game_id    uuid not null references public.games(id) on delete cascade,
  action     text not null,
  model      text,
  mode       text,
  ms         int,
  ok         boolean not null,
  error      text,
  created_at timestamptz not null default now()
);
create index if not exists game_log_game on public.game_log (game_id, created_at);
alter table public.game_log enable row level security;
revoke all on public.game_log from anon, authenticated;
grant select on public.game_log to authenticated;
drop policy if exists log_dm_read on public.game_log;
create policy log_dm_read on public.game_log
  for select to authenticated using (public.is_game_dm(game_id));

-- Players' mute/board flags are visible to everyone in the game already
-- (the players table is readable by members), which the pages use to show
-- "muted" to the person concerned.
