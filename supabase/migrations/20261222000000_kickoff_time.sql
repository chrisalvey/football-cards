-- Football Cards: kickoff times, so a host can set up games days ahead.
--
-- games.kickoff_at -> when the real game starts (null: no set time, cards are
--                     live as soon as the game exists, as before). Browsers keep
--                     cards locked until then and count down to it.
-- create_game()    -> takes an optional kickoff time.
-- set_kickoff()    -> host only: change the kickoff time, or start now (now()),
--                     or clear it (null). Everyone's screen updates live.

alter table public.games add column kickoff_at timestamptz;

drop function public.create_game(text);

create function public.create_game(p_name text default 'Football Cards', p_kickoff timestamptz default null)
returns table (game_id uuid, code text)
language plpgsql security definer set search_path = public, extensions
as $$
declare
    alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  -- no 0/O, 1/I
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
            insert into games (code, name, kickoff_at)
            values (v_code, coalesce(nullif(trim(p_name), ''), 'Football Cards'), p_kickoff)
            returning id into v_id;
            exit;
        exception when unique_violation then
            -- code collision, try again
        end;
    end loop;
    return query select v_id, v_code;
end;
$$;

revoke all on function public.create_game(text, timestamptz) from public;
grant execute on function public.create_game(text, timestamptz) to anon, authenticated;

create function public.set_kickoff(p_player_id uuid, p_token uuid, p_kickoff timestamptz)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
    v_game_id uuid;
begin
    if p_kickoff is not null and p_kickoff > now() + interval '60 days' then
        raise exception 'Kickoff time must be within the next 60 days' using errcode = '22023';
    end if;
    select g.id into v_game_id
      from games g
      join players p on p.id = g.host_player_id
      join player_private pp on pp.player_id = p.id
     where p.id = p_player_id and pp.token = p_token and g.status = 'active';
    if not found then
        return false;   -- not the host, or the game is over
    end if;
    update games set kickoff_at = p_kickoff where id = v_game_id;
    return true;
end;
$$;

revoke all on function public.set_kickoff(uuid, uuid, timestamptz) from public;
grant execute on function public.set_kickoff(uuid, uuid, timestamptz) to anon, authenticated;
