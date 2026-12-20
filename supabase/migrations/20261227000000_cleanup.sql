-- Cleanup after the defensive chain was removed (Dec 20, 2026):
-- save_progress no longer accepts 'chain' events from phones (old ones stay in past games' feeds),
-- and the foreign keys Supabase flagged get indexes (faster deletes and joins).

create or replace function public.save_progress(p_player_id uuid, p_token uuid, p_score integer, p_cards_played integer,
                                                p_finished boolean, p_state jsonb, p_events jsonb default null::jsonb)
 returns boolean
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
    v_status text;
    v_game_id uuid;
    v_name text;
    v_leader_before uuid;
    v_leader_after uuid;
    v_trade record;
begin
    if p_state is not null and pg_column_size(p_state) > 65536 then
        raise exception 'Saved state is too large' using errcode = '22023';
    end if;
    select g.status, g.id, p.name into v_status, v_game_id, v_name
      from players p
      join player_private pp on pp.player_id = p.id
      join games g on g.id = p.game_id
     where p.id = p_player_id and pp.token = p_token
       for update of g;
    if not found then
        return false;
    end if;
    if v_status = 'ended' then
        raise exception 'This game has ended' using errcode = '22023';
    end if;
    if p_state is not null then
        for v_trade in
            select t.id, t.gave, t.took from card_trades t
             where t.to_player = p_player_id and t.id > coalesce((p_state->>'tradeSeq')::bigint, 0)
             order by t.id
        loop
            p_state := apply_trade(p_state, v_trade.gave, v_trade.took->>'id', v_trade.id);
        end loop;
    end if;
    v_leader_before := sole_leader(v_game_id);
    update players p
       set score = p_score,
           cards_played = greatest(p_cards_played, 0),
           finished = coalesce(p_finished, false),
           updated_at = now()
     where p.id = p_player_id;
    update player_private pp set state = p_state where pp.player_id = p_player_id;
    if jsonb_typeof(p_events) = 'array' then
        insert into game_events (game_id, player_id, player_name, kind, card, points, detail)
        select v_game_id, p_player_id, v_name, e->>'kind',
               left(e->>'card', 40),
               case when (e->>'points') ~ '^-?[0-9]{1,6}$' then (e->>'points')::integer else 0 end,
               left(e->>'detail', 80)
          from (select e from jsonb_array_elements(p_events) e limit 20) s
         where jsonb_typeof(e) = 'object'
           and e->>'kind' in ('play', 'undo', 'discard', 'milestone', 'swap');
    end if;
    v_leader_after := sole_leader(v_game_id);
    if v_leader_after is not null and v_leader_after is distinct from v_leader_before then
        insert into game_events (game_id, player_id, player_name, kind, points)
        select v_game_id, p.id, p.name, 'lead', p.score from players p where p.id = v_leader_after;
    end if;
    return true;
end;
$function$;

create index if not exists card_trades_from_player_idx on public.card_trades (from_player);
create index if not exists card_trades_game_id_idx on public.card_trades (game_id);
create index if not exists event_reactions_player_id_idx on public.event_reactions (player_id);
create index if not exists game_events_player_id_idx on public.game_events (player_id);
create index if not exists games_host_player_id_idx on public.games (host_player_id);
