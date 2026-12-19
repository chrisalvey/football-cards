-- Football Cards: in-game chat and Swap announcements.
--
-- Chat messages live in the play-by-play feed (game_events, kind 'chat'),
-- so they arrive with the same live updates, sit next to the plays they're
-- about, and can get the same emoji reactions. The message text goes in
-- `detail`, which grows from 80 to 200 characters for it.
--
-- send_chat()    -> the only way to post: checks the player's token, trims
--                   the text to 1..200 characters, at most 5 per 10 seconds.
--                   Allowed after the game ends too, for the post-game talk.
-- save_progress  -> also accepts 'swap' events (a player used a 🔄 Swap).

alter table public.game_events drop constraint game_events_kind_check;
alter table public.game_events add constraint game_events_kind_check check (kind in
    ('join', 'play', 'undo', 'discard', 'milestone', 'chain', 'swap', 'chat',
     'lead', 'end_penalty', 'game_end'));

alter table public.game_events drop constraint game_events_detail_check;
alter table public.game_events add constraint game_events_detail_check check (char_length(detail) <= 200);

create function public.send_chat(p_player_id uuid, p_token uuid, p_body text)
returns bigint
language plpgsql security definer set search_path = public
as $$
declare
    v_game_id uuid;
    v_name text;
    v_body text;
    v_id bigint;
begin
    select p.game_id, p.name into v_game_id, v_name
      from players p
      join player_private pp on pp.player_id = p.id
     where p.id = p_player_id and pp.token = p_token;
    if not found then
        return null;
    end if;

    -- No control characters; runs of whitespace become one space.
    v_body := btrim(regexp_replace(regexp_replace(coalesce(p_body, ''), '[[:cntrl:]]', ' ', 'g'), '\s+', ' ', 'g'));
    if v_body = '' then
        raise exception 'Type a message first' using errcode = '22023';
    end if;
    v_body := left(v_body, 200);

    if (select count(*) from game_events e
         where e.player_id = p_player_id and e.kind = 'chat'
           and e.created_at > now() - interval '10 seconds') >= 5 then
        raise exception 'Slow down! Wait a few seconds before sending more.' using errcode = '22023';
    end if;

    insert into game_events (game_id, player_id, player_name, kind, detail)
    values (v_game_id, p_player_id, v_name, 'chat', v_body)
    returning id into v_id;
    return v_id;
end;
$$;

revoke all on function public.send_chat(uuid, uuid, text) from public;
grant execute on function public.send_chat(uuid, uuid, text) to anon, authenticated;

-- save_progress: unchanged except that 'swap' joins the kinds a browser may send.
create or replace function public.save_progress(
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
           and e->>'kind' in ('play', 'undo', 'discard', 'milestone', 'chain', 'swap');
    end if;

    v_leader_after := sole_leader(v_game_id);
    if v_leader_after is not null and v_leader_after is distinct from v_leader_before then
        insert into game_events (game_id, player_id, player_name, kind, points)
        select v_game_id, p.id, p.name, 'lead', p.score from players p where p.id = v_leader_after;
    end if;

    return true;
end;
$$;
