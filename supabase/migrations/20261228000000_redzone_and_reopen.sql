-- RedZone games (a bigger deck for watching many games at once) and reopening a game
-- ended by mistake (Dec 21, 2026).

-- 📺 RedZone: phones deal twice the common cards. Anyone can read it, like the name.
alter table public.games add column if not exists redzone boolean not null default false;
grant select (redzone) on public.games to anon, authenticated;

drop function if exists public.create_game(text, timestamptz);
create or replace function public.create_game(p_name text default 'Football Cards',
                                              p_kickoff timestamptz default null,
                                              p_redzone boolean default false)
 returns table(game_id uuid, code text)
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
    alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    v_code text;
    v_id uuid;
begin
    if p_kickoff is not null and (p_kickoff > now() + interval '60 days' or p_kickoff < now() - interval '1 day') then
        raise exception 'Kickoff time must be within the next 60 days' using errcode = '22023';
    end if;
    loop
        v_code := '';
        for i in 1..5 loop
            v_code := v_code || substr(alphabet, 1 + (get_byte(gen_random_bytes(1), 0) % length(alphabet)), 1);
        end loop;
        begin
            insert into games (code, name, kickoff_at, redzone)
            values (v_code, coalesce(nullif(trim(p_name), ''), 'Football Cards'), p_kickoff, coalesce(p_redzone, false))
            returning id into v_id;
            exit;
        exception when unique_violation then
        end;
    end loop;
    return query select v_id, v_code;
end;
$function$;
grant execute on function public.create_game(text, timestamptz, boolean) to anon, authenticated;

-- ↶ Reopen: the player who ended a game can undo it for 10 minutes. Gives back every
-- end-of-game hand penalty and removes the game-over feed lines (end_game writes them
-- all in one transaction, so they share the game_end line's time).
create or replace function public.reopen_game(p_player_id uuid, p_token uuid)
 returns boolean
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
    v_game_id uuid;
    v_end_by uuid;
    v_end_at timestamptz;
begin
    select g.id into v_game_id
      from games g
      join players p on p.game_id = g.id
      join player_private pp on pp.player_id = p.id
     where p.id = p_player_id and pp.token = p_token
       for update of g;
    if not found then
        return false;
    end if;
    if (select status from games where id = v_game_id) <> 'ended' then
        return true;   -- already open
    end if;

    select e.player_id, e.created_at into v_end_by, v_end_at
      from game_events e
     where e.game_id = v_game_id and e.kind = 'game_end'
     order by e.id desc limit 1;
    if v_end_by is distinct from p_player_id then
        raise exception 'Only the player who ended the game can reopen it' using errcode = '22023';
    end if;
    if v_end_at < now() - interval '10 minutes' then
        raise exception 'It''s been more than 10 minutes, so this game can''t be reopened' using errcode = '22023';
    end if;

    update players p
       set score = p.score + coalesce((select -e.points from game_events e
                                         where e.game_id = v_game_id and e.kind = 'end_penalty'
                                           and e.created_at = v_end_at and e.player_id = p.id), 0),
           finished = false,
           updated_at = now()
     where p.game_id = v_game_id;

    update player_private pp
       set state = pp.state || jsonb_build_object(
               'score', coalesce((pp.state->>'score')::integer, 0)
                        + coalesce((select -e.points from game_events e
                                     where e.game_id = v_game_id and e.kind = 'end_penalty'
                                       and e.created_at = v_end_at and e.player_id = pp.player_id), 0),
               'finished', false,
               'version', coalesce((pp.state->>'version')::integer, 0) + 1)
     where pp.state is not null
       and pp.player_id in (select id from players where game_id = v_game_id);

    delete from event_reactions r
     using game_events e
     where r.event_id = e.id and e.game_id = v_game_id and e.created_at = v_end_at
       and e.kind in ('end_penalty', 'game_end', 'final_score', 'winner');
    delete from game_events e
     where e.game_id = v_game_id and e.created_at = v_end_at
       and e.kind in ('end_penalty', 'game_end', 'final_score', 'winner');

    update games set status = 'active' where id = v_game_id;
    return true;
end;
$function$;
grant execute on function public.reopen_game(uuid, uuid) to anon, authenticated;
