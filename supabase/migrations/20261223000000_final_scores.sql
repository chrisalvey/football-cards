-- Football Cards: when the host ends a game, post the final scores and
-- congratulate the winner in the feed & chat.
--
-- game_events kinds:
--   final_score -> one per player: points = final score, detail = place ("1", "2", ...;
--                  tied players share a place). Posted last place first, so the
--                  newest-first feed reads 1st, 2nd, 3rd... under the winner line.
--   winner      -> one line: player = the winner (the first, on a tie),
--                  player_name = every winner's name joined with " & ",
--                  points = the winning score, detail = number of winners.
-- end_game()    -> same as before, then posts those lines.

alter table public.game_events drop constraint game_events_kind_check;
alter table public.game_events add constraint game_events_kind_check check (kind in
    ('join', 'play', 'undo', 'discard', 'milestone', 'chain', 'swap', 'chat',
     'lead', 'end_penalty', 'game_end', 'final_score', 'winner'));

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

    -- Final scores, last place first (ids are increasing, the feed shows newest first).
    insert into game_events (game_id, player_id, player_name, kind, points, detail)
    select v_game_id, r.id, r.name, 'final_score', r.score, r.place::text
      from (select p.id, p.name, p.score, p.joined_at,
                   rank() over (order by p.score desc) as place
              from players p where p.game_id = v_game_id) r
     order by r.place desc, r.joined_at desc;

    -- The winner (or winners, on a tie), posted last so it sits on top.
    insert into game_events (game_id, player_id, player_name, kind, points, detail)
    select v_game_id,
           (array_agg(w.id order by w.joined_at))[1],
           string_agg(w.name, ' & ' order by w.joined_at),
           'winner',
           max(w.score),
           count(*)::text
      from (select p.id, p.name, p.score, p.joined_at
              from players p
             where p.game_id = v_game_id
               and p.score = (select max(score) from players where game_id = v_game_id)) w
    having count(*) > 0;

    update games set status = 'ended' where id = v_game_id;
    return true;
end;
$$;

revoke all on function public.end_game(uuid, uuid) from public;
grant execute on function public.end_game(uuid, uuid) to anon, authenticated;
