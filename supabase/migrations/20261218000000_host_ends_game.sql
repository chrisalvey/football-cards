-- Football Cards: only the host can end a game, and ending it ends it for everyone.
--
-- games.host_player_id  -> the first player to join (the person who tapped
--                          Host New Game: the browser creates the game and
--                          joins it straight away).
-- end_game()            -> host only. Takes each player's unplayed cards off
--                          their score (same rule as the solo End Game), marks
--                          everyone finished and closes the game.
-- save_progress()       -> refuses plays once the game has ended.
-- join_game() / resume_player() also return is_host and game_status.

alter table public.games
    add column host_player_id uuid references public.players(id) on delete set null;

-- Return types change, so the old versions have to be dropped first.
drop function public.join_game(text, text, text);
drop function public.resume_player(uuid, uuid);

create function public.join_game(p_code text, p_name text, p_pin text)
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

    return query select v_player.id, v_priv.token, v_game.id, v_game.code, v_player.name,
                        0, 0, false, null::jsonb, false,
                        v_game.host_player_id = v_player.id, v_game.status;
end;
$$;

create function public.resume_player(p_player_id uuid, p_token uuid)
returns table (
    player_id uuid, token uuid, game_id uuid, game_code text, player_name text,
    score integer, cards_played integer, finished boolean, state jsonb, rejoined boolean,
    is_host boolean, game_status text
)
language sql security definer set search_path = public
as $$
    select p.id, pp.token, g.id, g.code, p.name, p.score, p.cards_played, p.finished, pp.state, true,
           g.host_player_id is not distinct from p.id, g.status
      from players p
      join player_private pp on pp.player_id = p.id
      join games g on g.id = p.game_id
     where p.id = p_player_id and pp.token = p_token;
$$;

-- ---------------------------------------------------------------------------
-- save_progress: now refuses plays once the game has ended.
-- ---------------------------------------------------------------------------
create or replace function public.save_progress(
    p_player_id uuid, p_token uuid, p_score integer, p_cards_played integer,
    p_finished boolean, p_state jsonb
)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
    v_status text;
begin
    if p_state is not null and pg_column_size(p_state) > 65536 then
        raise exception 'Saved state is too large' using errcode = '22023';
    end if;

    select g.status into v_status
      from players p
      join player_private pp on pp.player_id = p.id
      join games g on g.id = p.game_id
     where p.id = p_player_id and pp.token = p_token;
    if not found then
        return false;
    end if;
    if v_status = 'ended' then
        raise exception 'This game has ended' using errcode = '22023';
    end if;

    update players p
       set score = p_score,
           cards_played = greatest(p_cards_played, 0),
           finished = coalesce(p_finished, false),
           updated_at = now()
     where p.id = p_player_id;

    update player_private pp set state = p_state where pp.player_id = p_player_id;
    return true;
end;
$$;

-- ---------------------------------------------------------------------------
-- end_game: host only. Final score = score - points of cards still in hand.
-- Returns false if this browser's token isn't the host's.
-- ---------------------------------------------------------------------------
create function public.end_game(p_player_id uuid, p_token uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
    v_game_id uuid;
begin
    select g.id into v_game_id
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

    with penalties as (
        select p.id,
               coalesce((select sum((c->>'points')::integer)
                           from jsonb_array_elements(coalesce(pp.state->'hand', '[]'::jsonb)) c), 0) as penalty
          from players p
          join player_private pp on pp.player_id = p.id
         where p.game_id = v_game_id and not p.finished
    ),
    upd_private as (
        update player_private pp
           set state = case when pp.state is null then null else
                   pp.state || jsonb_build_object(
                       'score', (pp.state->>'score')::integer - pen.penalty,
                       'finished', true,
                       'version', coalesce((pp.state->>'version')::integer, 0) + 1)
               end
          from penalties pen
         where pp.player_id = pen.id
    )
    update players p
       set score = p.score - pen.penalty,
           finished = true,
           updated_at = now()
      from penalties pen
     where p.id = pen.id;

    update games set status = 'ended' where id = v_game_id;
    return true;
end;
$$;

revoke all on function public.join_game(text, text, text) from public;
revoke all on function public.resume_player(uuid, uuid) from public;
revoke all on function public.end_game(uuid, uuid) from public;
grant execute on function public.join_game(text, text, text) to anon, authenticated;
grant execute on function public.resume_player(uuid, uuid) to anon, authenticated;
grant execute on function public.end_game(uuid, uuid) to anon, authenticated;

-- Live "game over" for everyone.
do $$
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        alter publication supabase_realtime add table public.games;
    end if;
end $$;
