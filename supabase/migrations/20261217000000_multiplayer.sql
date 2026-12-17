-- Football Cards: multiplayer games, players and resumable progress.
--
-- Tables are readable by the browser (anon key) only where it is safe:
--   games, players  -> public (join codes, names, scores) so the live
--                      leaderboard can use Supabase Realtime.
--   player_private  -> never readable directly. Holds the PIN hash, the
--                      session token and the saved hand/deck.
-- All writes go through SECURITY DEFINER functions below, so a player can
-- only change their own row and only with their token or PIN.

create extension if not exists pgcrypto with schema extensions;

create table public.games (
    id          uuid primary key default gen_random_uuid(),
    code        text not null unique check (code ~ '^[A-Z2-9]{5}$'),
    name        text not null default 'Football Cards' check (char_length(name) between 1 and 60),
    status      text not null default 'active' check (status in ('active', 'ended')),
    created_at  timestamptz not null default now()
);

create table public.players (
    id            uuid primary key default gen_random_uuid(),
    game_id       uuid not null references public.games(id) on delete cascade,
    name          text not null check (char_length(name) between 1 and 24),
    score         integer not null default 0,
    cards_played  integer not null default 0,
    finished      boolean not null default false,
    joined_at     timestamptz not null default now(),
    updated_at    timestamptz not null default now()
);

-- One name per game, case-insensitive: the name is how a player is found again.
create unique index players_game_name_key on public.players (game_id, lower(name));
create index players_game_score_idx on public.players (game_id, score desc);

create table public.player_private (
    player_id        uuid primary key references public.players(id) on delete cascade,
    pin_hash         text not null,
    token            uuid not null default gen_random_uuid(),
    state            jsonb,
    failed_attempts  integer not null default 0,
    locked_until     timestamptz
);

alter table public.games          enable row level security;
alter table public.players        enable row level security;
alter table public.player_private enable row level security;

create policy "games are readable"   on public.games   for select using (true);
create policy "players are readable" on public.players for select using (true);
-- No policies on player_private: only the functions below can touch it.

revoke all on public.player_private from anon, authenticated;
revoke insert, update, delete on public.games, public.players from anon, authenticated;
grant select on public.games, public.players to anon, authenticated;

-- ---------------------------------------------------------------------------
-- create_game: returns a fresh 5-character join code.
-- ---------------------------------------------------------------------------
create or replace function public.create_game(p_name text default 'Football Cards')
returns table (game_id uuid, code text)
language plpgsql security definer set search_path = public, extensions
as $$
declare
    alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  -- no 0/O, 1/I
    v_code text;
    v_id uuid;
begin
    loop
        v_code := '';
        for i in 1..5 loop
            v_code := v_code || substr(alphabet, 1 + (get_byte(gen_random_bytes(1), 0) % length(alphabet)), 1);
        end loop;
        begin
            insert into games (code, name)
            values (v_code, coalesce(nullif(trim(p_name), ''), 'Football Cards'))
            returning id into v_id;
            exit;
        exception when unique_violation then
            -- code collision, try again
        end;
    end loop;
    return query select v_id, v_code;
end;
$$;

-- ---------------------------------------------------------------------------
-- join_game: join a game, or re-join it with the same name and PIN.
-- Returns the player's token (keep it in the browser) and any saved state,
-- so a player who lost their browser data gets their score and hand back.
-- ---------------------------------------------------------------------------
create or replace function public.join_game(p_code text, p_name text, p_pin text)
returns table (
    player_id uuid, token uuid, game_id uuid, game_code text, player_name text,
    score integer, cards_played integer, finished boolean, state jsonb, rejoined boolean
)
language plpgsql security definer set search_path = public, extensions
as $$
declare
    v_game games%rowtype;
    v_player players%rowtype;
    v_priv player_private%rowtype;
    v_name text := trim(p_name);
begin
    if p_pin is null or p_pin !~ '^[0-9]{4,8}$' then
        raise exception 'PIN must be 4 to 8 digits' using errcode = '22023';
    end if;
    if v_name is null or char_length(v_name) not between 1 and 24 then
        raise exception 'Name must be 1 to 24 characters' using errcode = '22023';
    end if;

    select * into v_game from games g where g.code = upper(trim(p_code));
    if not found then
        raise exception 'No game with code %', upper(trim(p_code)) using errcode = 'P0002';
    end if;

    select * into v_player from players p
     where p.game_id = v_game.id and lower(p.name) = lower(v_name);

    if found then
        -- Re-join: the PIN must match.
        select * into v_priv from player_private pp where pp.player_id = v_player.id for update;
        if v_priv.locked_until is not null and v_priv.locked_until > now() then
            raise exception 'Too many wrong PINs. Try again in a few minutes.' using errcode = '28000';
        end if;
        if v_priv.pin_hash <> crypt(p_pin, v_priv.pin_hash) then
            update player_private pp
               set failed_attempts = pp.failed_attempts + 1,
                   locked_until = case when pp.failed_attempts + 1 >= 5
                                       then now() + interval '5 minutes' end
             where pp.player_id = v_player.id;
            -- RAISE would roll back the counter, so return an error row instead.
            return query select null::uuid, null::uuid, v_game.id, v_game.code, v_player.name,
                                null::integer, null::integer, null::boolean, null::jsonb, false;
            return;
        end if;
        update player_private pp set failed_attempts = 0, locked_until = null
         where pp.player_id = v_player.id;
        return query select v_player.id, v_priv.token, v_game.id, v_game.code, v_player.name,
                            v_player.score, v_player.cards_played, v_player.finished, v_priv.state, true;
        return;
    end if;

    if v_game.status <> 'active' then
        raise exception 'This game has ended' using errcode = '22023';
    end if;

    insert into players (game_id, name) values (v_game.id, v_name) returning * into v_player;
    insert into player_private (player_id, pin_hash)
    values (v_player.id, crypt(p_pin, gen_salt('bf'))) returning * into v_priv;

    return query select v_player.id, v_priv.token, v_game.id, v_game.code, v_player.name,
                        0, 0, false, null::jsonb, false;
end;
$$;

-- ---------------------------------------------------------------------------
-- resume_player: silent re-connect using the token saved in the browser.
-- ---------------------------------------------------------------------------
create or replace function public.resume_player(p_player_id uuid, p_token uuid)
returns table (
    player_id uuid, token uuid, game_id uuid, game_code text, player_name text,
    score integer, cards_played integer, finished boolean, state jsonb, rejoined boolean
)
language sql security definer set search_path = public
as $$
    select p.id, pp.token, g.id, g.code, p.name, p.score, p.cards_played, p.finished, pp.state, true
      from players p
      join player_private pp on pp.player_id = p.id
      join games g on g.id = p.game_id
     where p.id = p_player_id and pp.token = p_token;
$$;

-- ---------------------------------------------------------------------------
-- save_progress: called after every play. Returns false if the token is wrong.
-- ---------------------------------------------------------------------------
create or replace function public.save_progress(
    p_player_id uuid, p_token uuid, p_score integer, p_cards_played integer,
    p_finished boolean, p_state jsonb
)
returns boolean
language plpgsql security definer set search_path = public
as $$
begin
    if p_state is not null and pg_column_size(p_state) > 65536 then
        raise exception 'Saved state is too large' using errcode = '22023';
    end if;

    update players p
       set score = p_score,
           cards_played = greatest(p_cards_played, 0),
           finished = coalesce(p_finished, false),
           updated_at = now()
     where p.id = p_player_id
       and exists (select 1 from player_private pp
                    where pp.player_id = p.id and pp.token = p_token);
    if not found then
        return false;
    end if;

    update player_private pp set state = p_state where pp.player_id = p_player_id;
    return true;
end;
$$;

revoke all on function public.create_game(text) from public;
revoke all on function public.join_game(text, text, text) from public;
revoke all on function public.resume_player(uuid, uuid) from public;
revoke all on function public.save_progress(uuid, uuid, integer, integer, boolean, jsonb) from public;
grant execute on function public.create_game(text) to anon, authenticated;
grant execute on function public.join_game(text, text, text) to anon, authenticated;
grant execute on function public.resume_player(uuid, uuid) to anon, authenticated;
grant execute on function public.save_progress(uuid, uuid, integer, integer, boolean, jsonb) to anon, authenticated;

-- Live leaderboard updates.
do $$
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        alter publication supabase_realtime add table public.players;
    end if;
end $$;
