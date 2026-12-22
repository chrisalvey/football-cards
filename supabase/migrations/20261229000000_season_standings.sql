-- Season standings, and the list of past player names for the join form (Dec 22, 2026).
-- There are no accounts: a player is whoever typed that name, ignoring capitals and extra spaces.

-- Standings across every finished game. Only for someone in a game that has kicked off
-- (their player id and token prove it); anyone else gets no rows.
--   * A game counts for a player who played 10+ cards in it, so leaving early doesn't hurt.
--   * "Beaten" = players they finished ahead of; "lost" = players who finished ahead of them.
-- The phone sorts the rows and decides who has enough games to be ranked.
create or replace function public.season_standings(p_player_id uuid, p_token uuid)
 returns table(name text, games integer, wins integer, beaten integer, lost integer, tied integer, is_me boolean)
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare
    v_me text;
begin
    select lower(regexp_replace(trim(p.name), '\s+', ' ', 'g')) into v_me
      from players p
      join player_private pp on pp.player_id = p.id
      join games g on g.id = p.game_id
     where p.id = p_player_id and pp.token = p_token
       and (g.kickoff_at is null or g.kickoff_at <= now());
    if not found then
        return;
    end if;

    return query
    with entries as (
        select p.id, p.game_id, p.score, p.joined_at,
               regexp_replace(trim(p.name), '\s+', ' ', 'g') as shown,
               lower(regexp_replace(trim(p.name), '\s+', ' ', 'g')) as who
          from players p join games g on g.id = p.game_id
         where g.status = 'ended' and g.name not like 'QA %' and p.cards_played >= 10
    ), results as (
        select e.who, e.shown, e.joined_at,
               count(o.id) filter (where o.score < e.score) as beat,
               count(o.id) filter (where o.score > e.score) as lose,
               count(o.id) filter (where o.score = e.score) as tie
          from entries e
          join entries o on o.game_id = e.game_id and o.id <> e.id   -- needs someone to play against
         group by e.id, e.who, e.shown, e.joined_at
    )
    select (array_agg(r.shown order by r.joined_at desc))[1],
           count(*)::integer,
           count(*) filter (where r.lose = 0)::integer,
           sum(r.beat)::integer, sum(r.lose)::integer, sum(r.tie)::integer,
           r.who = v_me
      from results r
     group by r.who;
end;
$function$;
revoke all on function public.season_standings(uuid, uuid) from public;
grant execute on function public.season_standings(uuid, uuid) to anon, authenticated;

-- Past names for the join form's drop-down: needs the code of a game still being played.
create or replace function public.past_player_names(p_code text)
 returns table(name text, in_game boolean)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
    with target as (
        select g.id from games g where g.code = upper(trim(p_code)) and g.status = 'active'
    ), entries as (
        select regexp_replace(trim(p.name), '\s+', ' ', 'g') as shown, p.joined_at,
               p.game_id = t.id as here
          from target t cross join players p join games g on g.id = p.game_id
         where g.name not like 'QA %' or g.id = t.id
    )
    select (array_agg(e.shown order by e.joined_at desc))[1], bool_or(e.here)
      from entries e
     group by lower(e.shown)
     order by lower(e.shown)
     limit 200;
$function$;
revoke all on function public.past_player_names(text) from public;
grant execute on function public.past_player_names(text) to anon, authenticated;
