-- Trade Deadline: the feed line names both cards, so the player who lost a card
-- can see what happened. game_events.extra holds {gave, took} card names
-- (gave: the trader's card, took: the card taken from the other player).

alter table public.game_events add column if not exists extra jsonb;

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

    insert into game_events (game_id, player_id, player_name, kind, card, detail, extra)
    values (v_game.id, p_player_id, v_me.name, 'trade', 'Trade Deadline', v_other.name,
            jsonb_build_object('gave', p_give->>'name', 'took', v_take->>'name'));

    return query select v_took, v_other.name;
end;
$$;
