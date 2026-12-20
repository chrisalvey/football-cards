-- Football Cards: the 🔀 Trade Deadline card, and free-to-hold jackpot cards.
--
-- card_trades    -> one row per trade. The player who played Trade Deadline gives a
--                   random card of theirs and gets a random card from a random other
--                   player's hand. Private: only these functions read it.
-- apply_trade()  -> puts a trade into a saved game state (idempotent).
-- trade_card()   -> plays a trade: changes both saved hands, posts a 'trade' feed event
--                   (player = trader, detail = the other player's name).
-- save_progress  -> same as before, plus: a save made before the phone heard about a
--                   trade (state.tradeSeq older than the trade) gets the trade applied,
--                   so an old hand can't undo it.
-- end_game       -> same as before, but ⭐ rare and 🏆 legendary cards left in hand cost
--                   nothing (jackpots are free to hold).
--
-- Moved cards get a new id (old id + "_t" + trade id): ids are only unique within one
-- player's deck, and every player has the same deck.

create table public.card_trades (
    id          bigint generated always as identity primary key,
    game_id     uuid not null references public.games(id) on delete cascade,
    from_player uuid not null references public.players(id) on delete cascade,
    to_player   uuid not null references public.players(id) on delete cascade,
    gave        jsonb not null,   -- the card to_player receives (new id)
    took        jsonb not null,   -- the card to_player loses (its old id)
    created_at  timestamptz not null default now()
);
create index card_trades_to_idx on public.card_trades (to_player, id);
alter table public.card_trades enable row level security;
revoke all on public.card_trades from anon, authenticated;

alter table public.game_events drop constraint game_events_kind_check;
alter table public.game_events add constraint game_events_kind_check check (kind in
    ('join', 'play', 'undo', 'discard', 'milestone', 'chain', 'swap', 'chat',
     'lead', 'end_penalty', 'game_end', 'final_score', 'winner', 'trade'));

-- Put one trade into a saved state: the receiving player loses `took_id`, gains `gave`.
-- Already applied (gave's id is somewhere in the state): only the bookkeeping changes.
-- The lost card has been played or discarded meanwhile: `gave` is added anyway.
create or replace function public.apply_trade(p_state jsonb, p_gave jsonb, p_took_id text, p_seq bigint)
returns jsonb
language plpgsql immutable set search_path = public
as $$
declare
    v_hand jsonb := coalesce(p_state->'hand', '[]'::jsonb);
    v_all  jsonb := coalesce(p_state->'hand', '[]'::jsonb) || coalesce(p_state->'cards', '[]'::jsonb)
                    || coalesce(p_state->'discardPile', '[]'::jsonb);
begin
    if p_state is null then
        return null;
    end if;
    if not exists (select 1 from jsonb_array_elements(v_all) c where c->>'id' = p_gave->>'id') then
        if exists (select 1 from jsonb_array_elements(v_hand) c where c->>'id' = p_took_id) then
            select coalesce(jsonb_agg(case when c->>'id' = p_took_id then p_gave else c end order by n), '[]'::jsonb)
              into v_hand
              from jsonb_array_elements(v_hand) with ordinality as h(c, n);
        else
            v_hand := v_hand || jsonb_build_array(p_gave);
        end if;
        p_state := p_state || jsonb_build_object(
            'hand', v_hand,
            'cards', coalesce((select jsonb_agg(c order by n) from jsonb_array_elements(coalesce(p_state->'cards', '[]'::jsonb))
                               with ordinality as d(c, n) where c->>'id' <> p_took_id), '[]'::jsonb),
            'discardPile', coalesce((select jsonb_agg(c order by n) from jsonb_array_elements(coalesce(p_state->'discardPile', '[]'::jsonb))
                               with ordinality as d(c, n) where c->>'id' <> p_took_id), '[]'::jsonb));
    end if;
    -- Undo can't reach back across a trade.
    return p_state || jsonb_build_object('tradeSeq', greatest(coalesce((p_state->>'tradeSeq')::bigint, 0), p_seq),
                                         'playHistory', '[]'::jsonb);
end;
$$;

revoke all on function public.apply_trade(jsonb, jsonb, text, bigint) from public, anon, authenticated;

-- 🔀 Trade Deadline. p_give: the card (as saved) the trader gives, picked at random by
-- their phone. Returns the card they get and who from; no rows if there's no one to
-- trade with.
create or replace function public.trade_card(p_player_id uuid, p_token uuid, p_give jsonb)
returns table (took jsonb, partner_name text)
language plpgsql security definer set search_path = public
as $$
declare
    v_game games%rowtype;
    v_me players%rowtype;
    v_my_state jsonb;
    v_other players%rowtype;
    v_other_state jsonb;
    v_take jsonb;
    v_seq bigint;
    v_gave jsonb;
    v_took jsonb;
begin
    select g.* into v_game
      from games g join players p on p.game_id = g.id
      join player_private pp on pp.player_id = p.id
     where p.id = p_player_id and pp.token = p_token
       for update of g;   -- one trade (or save) per game at a time
    if not found then
        raise exception 'This browser is no longer signed in to the game.' using errcode = '28000';
    end if;
    if v_game.status <> 'active' then
        raise exception 'This game has ended' using errcode = '22023';
    end if;
    if v_game.kickoff_at is not null and v_game.kickoff_at > now() then
        raise exception 'Cards unlock at kickoff.' using errcode = '22023';
    end if;
    if jsonb_typeof(p_give) <> 'object' or char_length(coalesce(p_give->>'id', '')) not between 1 and 80
       or char_length(coalesce(p_give->>'name', '')) not between 1 and 40
       or coalesce(p_give->>'points', '0') !~ '^-?[0-9]{1,3}$' then
        raise exception 'Not a card' using errcode = '22023';
    end if;

    select p.* into v_me from players p where p.id = p_player_id;
    select pp.state into v_my_state from player_private pp where pp.player_id = p_player_id for update;
    if v_me.finished then
        raise exception 'This game has ended' using errcode = '22023';
    end if;
    if v_my_state is null or not exists (
        select 1 from jsonb_array_elements(coalesce(v_my_state->'hand', '[]'::jsonb)) c where c->>'id' = p_give->>'id') then
        raise exception 'Your hand is still saving. Try again in a moment.' using errcode = '22023';
    end if;

    -- A random other player who still has cards.
    select p.* into v_other
      from players p join player_private pp on pp.player_id = p.id
     where p.game_id = v_game.id and p.id <> p_player_id and not p.finished
       and jsonb_array_length(coalesce(pp.state->'hand', '[]'::jsonb)) > 0
     order by random() limit 1;
    if not found then
        return;   -- no one to trade with
    end if;
    select pp.state into v_other_state from player_private pp where pp.player_id = v_other.id for update;

    select c into v_take
      from jsonb_array_elements(v_other_state->'hand') c
     order by random() limit 1;

    v_seq := nextval(pg_get_serial_sequence('public.card_trades', 'id'));
    v_gave := jsonb_build_object('id', left(p_give->>'id', 60) || '_t' || v_seq, 'name', p_give->>'name',
                                 'points', (p_give->>'points')::integer, 'type', p_give->>'type',
                                 'rarity', p_give->>'rarity', 'category', p_give->>'category');
    v_took := v_take || jsonb_build_object('id', left(v_take->>'id', 60) || '_t' || v_seq);

    insert into card_trades (id, game_id, from_player, to_player, gave, took)
    overriding system value
    values (v_seq, v_game.id, p_player_id, v_other.id, v_gave, v_take);

    -- Their hand: loses the taken card, gets mine.
    update player_private pp
       set state = apply_trade(v_other_state, v_gave, v_take->>'id', v_seq)
                   || jsonb_build_object('version', coalesce((v_other_state->>'version')::integer, 0) + 1)
     where pp.player_id = v_other.id;

    -- My hand: the given card is replaced by the taken one. (My phone does the same and saves.)
    update player_private pp
       set state = v_my_state || jsonb_build_object('hand',
               (select jsonb_agg(case when c->>'id' = p_give->>'id' then v_took else c end order by n)
                  from jsonb_array_elements(v_my_state->'hand') with ordinality as h(c, n)))
     where pp.player_id = p_player_id;

    insert into game_events (game_id, player_id, player_name, kind, card, detail)
    values (v_game.id, p_player_id, v_me.name, 'trade', 'Trade Deadline', v_other.name);

    return query select v_took, v_other.name;
end;
$$;

revoke all on function public.trade_card(uuid, uuid, jsonb) from public;
grant execute on function public.trade_card(uuid, uuid, jsonb) to anon, authenticated;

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
       for update of g;   -- one save per game at a time, so lead changes are announced once
    if not found then
        return false;
    end if;
    if v_status = 'ended' then
        raise exception 'This game has ended' using errcode = '22023';
    end if;

    -- Trades this phone hadn't heard of when it saved: apply them to what it sent.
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

    if (select status from games where id = v_game_id) = 'ended' then
        return true;
    end if;

    -- Cards left in hand cost their points, except ⭐ rare and 🏆 legendary ones.
    with pen as (
        select p.id, p.name,
               coalesce((select sum(case when c->>'rarity' in ('rare', 'legendary') then 0
                                         else (c->>'points')::integer end)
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

    insert into game_events (game_id, player_id, player_name, kind, points, detail)
    select v_game_id, r.id, r.name, 'final_score', r.score, r.place::text
      from (select p.id, p.name, p.score, p.joined_at,
                   rank() over (order by p.score desc) as place
              from players p where p.game_id = v_game_id) r
     order by r.place desc, r.joined_at desc;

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
