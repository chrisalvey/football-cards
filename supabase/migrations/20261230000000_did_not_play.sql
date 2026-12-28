-- Someone who never played a card isn't scored (Dec 28, 2026): no hand penalty, no place
-- in the final scores, and they can't win. Their final_score line says 'dnp' (didn't play).

create or replace function public.end_game(p_player_id uuid, p_token uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
    v_game_id uuid;
    v_ender_name text;
begin
    select g.id, p.name into v_game_id, v_ender_name
      from games g
      join players p on p.game_id = g.id
      join player_private pp on pp.player_id = p.id
     where p.id = p_player_id and pp.token = p_token
       for update of g;
    if not found then
        return false;
    end if;

    if (select status from games where id = v_game_id) = 'ended' then
        return true;
    end if;

    -- Cards left in hand cost their points, except ⭐ rare and 🏆 legendary ones.
    with pen as (
        select p.id, p.name,
               case when p.cards_played = 0 then 0 else
               coalesce((select sum(case when c->>'rarity' in ('rare', 'legendary') then 0
                                         else (c->>'points')::integer end)
                           from jsonb_array_elements(coalesce(pp.state->'hand', '[]'::jsonb)) c), 0) end as penalty,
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
    values (v_game_id, p_player_id, v_ender_name, 'game_end');

    insert into game_events (game_id, player_id, player_name, kind, points, detail)
    select v_game_id, r.id, r.name, 'final_score', r.score,
           case when r.played then r.place::text else 'dnp' end
      from (select p.id, p.name, p.score, p.joined_at, p.cards_played > 0 as played,
                   rank() over (partition by p.cards_played > 0 order by p.score desc) as place
              from players p where p.game_id = v_game_id) r
     order by r.played, r.place desc, r.joined_at desc;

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
               and p.cards_played > 0
               and p.score = (select max(score) from players
                               where game_id = v_game_id and cards_played > 0)) w
    having count(*) > 0;

    update games set status = 'ended' where id = v_game_id;
    return true;
end;
$$;
