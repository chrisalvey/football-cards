-- Football Cards: live play-by-play feed.
--
-- game_events  -> one row per thing worth announcing: card plays, undos,
--                 discards, milestone and chain bonuses (sent by the
--                 browser with each save), plus joins, lead changes,
--                 end-of-game hand penalties and the game ending (written
--                 by the database itself). Readable by everyone, streamed
--                 live with Supabase Realtime, written only by functions.

create table public.game_events (
    id           bigint generated always as identity primary key,
    game_id      uuid not null references public.games(id) on delete cascade,
    player_id    uuid references public.players(id) on delete cascade,
    player_name  text not null,
    kind         text not null check (kind in
                    ('join', 'play', 'undo', 'discard', 'milestone', 'chain',
                     'lead', 'end_penalty', 'game_end')),
    card         text check (char_length(card) <= 40),
    points       integer not null default 0,
    detail       text check (char_length(detail) <= 80),
    created_at   timestamptz not null default now()
);

create index game_events_game_idx on public.game_events (game_id, id desc);

alter table public.game_events enable row level security;
create policy "game events are readable" on public.game_events for select using (true);
revoke insert, update, delete on public.game_events from anon, authenticated;
grant select on public.game_events to anon, authenticated;

-- ---------------------------------------------------------------------------
-- The player who is strictly ahead of everyone else, or null (tie / alone).
-- ---------------------------------------------------------------------------
create function public.sole_leader(p_game_id uuid)
returns uuid
language sql stable security definer set search_path = public
as $$
    select case when count(*) >= 2
                 and (array_agg(score order by score desc))[1] > (array_agg(score order by score desc))[2]
                then (array_agg(id order by score desc))[1] end
      from players where game_id = p_game_id;
$$;
revoke all on function public.sole_leader(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- save_progress: now also takes the events behind this save (p_events) and
-- announces lead changes. Old browsers that don't send p_events still work.
-- ---------------------------------------------------------------------------
drop function public.save_progress(uuid, uuid, integer, integer, boolean, jsonb);

create function public.save_progress(
    p_player_id uuid, p_token uuid, p_score integer, p_cards_played integer,
    p_finished boolean, p_state jsonb, p_events jsonb default null
)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
    v_status text;
    v_game_id uuid;
    v_name text;
    v_leader_before uuid;
    v_leader_after uuid;
begin
    if p_state is not null and pg_column_size(p_state) > 65536 then
        raise exception 'Saved state is too large' using errcode = '22023';
    end if;

    select g.status, g.id, p.name into v_status, v_game_id, v_name
      from players p
      join player_private pp on pp.player_id = p.id
      join games g on g.id = p.game_id
     where p.id = p_player_id and pp.token = p_token
       for update of g;   -- one save per game at a time, so lead changes are announced once
    if not found then
        return false;
    end if;
    if v_status = 'ended' then
        raise exception 'This game has ended' using errcode = '22023';
    end if;

    v_leader_before := sole_leader(v_game_id);

    update players p
       set score = p_score,
           cards_played = greatest(p_cards_played, 0),
           finished = coalesce(p_finished, false),
           updated_at = now()
     where p.id = p_player_id;

    update player_private pp set state = p_state where pp.player_id = p_player_id;

    -- Events from the browser: only the kinds a player can cause, at most 20 per save.
    if jsonb_typeof(p_events) = 'array' then
        insert into game_events (game_id, player_id, player_name, kind, card, points, detail)
        select v_game_id, p_player_id, v_name, e->>'kind',
               left(e->>'card', 40),
               case when (e->>'points') ~ '^-?[0-9]{1,6}$' then (e->>'points')::integer else 0 end,
               left(e->>'detail', 80)
          from (select e from jsonb_array_elements(p_events) e limit 20) s
         where jsonb_typeof(e) = 'object'
           and e->>'kind' in ('play', 'undo', 'discard', 'milestone', 'chain');
    end if;

    v_leader_after := sole_leader(v_game_id);
    if v_leader_after is not null and v_leader_after is distinct from v_leader_before then
        insert into game_events (game_id, player_id, player_name, kind, points)
        select v_game_id, p.id, p.name, 'lead', p.score from players p where p.id = v_leader_after;
    end if;

    return true;
end;
$$;

-- ---------------------------------------------------------------------------
-- join_game: same as before, plus a "joined" event for new players.
-- ---------------------------------------------------------------------------
create or replace function public.join_game(p_code text, p_name text, p_pin text)
returns table (
    player_id uuid, token uuid, game_id uuid, game_code text, player_name text,
    score integer, cards_played integer, finished boolean, state jsonb, rejoined boolean,
    is_host boolean, game_status text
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

    select * into v_game from games g where g.code = upper(trim(p_code)) for update;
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
                                null::integer, null::integer, null::boolean, null::jsonb, false,
                                false, v_game.status;
            return;
        end if;
        update player_private pp set failed_attempts = 0, locked_until = null
         where pp.player_id = v_player.id;
        return query select v_player.id, v_priv.token, v_game.id, v_game.code, v_player.name,
                            v_player.score, v_player.cards_played, v_player.finished, v_priv.state, true,
                            v_game.host_player_id is not distinct from v_player.id, v_game.status;
        return;
    end if;

    if v_game.status <> 'active' then
        raise exception 'This game has ended' using errcode = '22023';
    end if;

    insert into players (game_id, name) values (v_game.id, v_name) returning * into v_player;
    insert into player_private (player_id, pin_hash)
    values (v_player.id, crypt(p_pin, gen_salt('bf'))) returning * into v_priv;

    -- The first player in is the host.
    if v_game.host_player_id is null then
        update games g set host_player_id = v_player.id where g.id = v_game.id;
        v_game.host_player_id := v_player.id;
    end if;

    insert into game_events (game_id, player_id, player_name, kind)
    values (v_game.id, v_player.id, v_player.name, 'join');

    return query select v_player.id, v_priv.token, v_game.id, v_game.code, v_player.name,
                        0, 0, false, null::jsonb, false,
                        v_game.host_player_id = v_player.id, v_game.status;
end;
$$;

-- ---------------------------------------------------------------------------
-- end_game: same as before, plus feed events for each hand penalty and the end.
-- ---------------------------------------------------------------------------
create or replace function public.end_game(p_player_id uuid, p_token uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
    v_game_id uuid;
    v_host_name text;
begin
    select g.id, p.name into v_game_id, v_host_name
      from games g
      join players p on p.id = g.host_player_id
      join player_private pp on pp.player_id = p.id
     where p.id = p_player_id and pp.token = p_token
       for update of g;
    if not found then
        return false;
    end if;

    -- Already ended: nothing to do (a second tap, or two devices).
    if (select status from games where id = v_game_id) = 'ended' then
        return true;
    end if;

    with pen as (
        select p.id, p.name,
               coalesce((select sum((c->>'points')::integer)
                           from jsonb_array_elements(coalesce(pp.state->'hand', '[]'::jsonb)) c), 0) as penalty,
               coalesce(jsonb_array_length(pp.state->'hand'), 0) as cards
          from players p
          join player_private pp on pp.player_id = p.id
         where p.game_id = v_game_id and not p.finished
    ),
    upd_private as (
        update player_private pp
           set state = pp.state || jsonb_build_object(
                   'score', (pp.state->>'score')::integer - pen.penalty,
                   'finished', true,
                   'version', coalesce((pp.state->>'version')::integer, 0) + 1)
          from pen
         where pp.player_id = pen.id and pp.state is not null
    ),
    upd_players as (
        update players p
           set score = p.score - pen.penalty,
               finished = true,
               updated_at = now()
          from pen
         where p.id = pen.id
    )
    insert into game_events (game_id, player_id, player_name, kind, points, detail)
    select v_game_id, pen.id, pen.name, 'end_penalty', -pen.penalty,
           pen.cards || case when pen.cards = 1 then ' card' else ' cards' end
      from pen
     where pen.penalty > 0;

    insert into game_events (game_id, player_id, player_name, kind)
    values (v_game_id, p_player_id, v_host_name, 'game_end');

    update games set status = 'ended' where id = v_game_id;
    return true;
end;
$$;

revoke all on function public.save_progress(uuid, uuid, integer, integer, boolean, jsonb, jsonb) from public;
revoke all on function public.join_game(text, text, text) from public;
revoke all on function public.end_game(uuid, uuid) from public;
grant execute on function public.save_progress(uuid, uuid, integer, integer, boolean, jsonb, jsonb) to anon, authenticated;
grant execute on function public.join_game(text, text, text) to anon, authenticated;
grant execute on function public.end_game(uuid, uuid) to anon, authenticated;

-- Live feed for everyone.
do $$
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        alter publication supabase_realtime add table public.game_events;
    end if;
end $$;
