-- Football Cards: emoji reactions on the play-by-play feed.
--
-- event_reactions -> one row per player per emoji per feed event.
--                    👏 🔥 😂, and 🚩 for "I don't believe that happened".
--                    Add-only: tapping the same emoji again changes nothing.
-- react()         -> the only way in: checks the player's token, that the
--                    event is in their game, and that it isn't their own.

create table public.event_reactions (
    event_id     bigint not null references public.game_events(id) on delete cascade,
    game_id      uuid not null references public.games(id) on delete cascade,
    player_id    uuid not null references public.players(id) on delete cascade,
    player_name  text not null,
    emoji        text not null check (emoji in ('👏', '🔥', '😂', '🚩')),
    created_at   timestamptz not null default now(),
    primary key (event_id, player_id, emoji)
);

create index event_reactions_game_idx on public.event_reactions (game_id);

alter table public.event_reactions enable row level security;
create policy "reactions are readable" on public.event_reactions for select using (true);
revoke insert, update, delete on public.event_reactions from anon, authenticated;
grant select on public.event_reactions to anon, authenticated;

create function public.react(p_player_id uuid, p_token uuid, p_event_id bigint, p_emoji text)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
    v_game_id uuid;
    v_name text;
    v_event game_events%rowtype;
begin
    select p.game_id, p.name into v_game_id, v_name
      from players p
      join player_private pp on pp.player_id = p.id
     where p.id = p_player_id and pp.token = p_token;
    if not found then
        return false;
    end if;

    select * into v_event from game_events e where e.id = p_event_id and e.game_id = v_game_id;
    if not found or v_event.player_id = p_player_id then
        return false;   -- not in your game, or your own play
    end if;

    insert into event_reactions (event_id, game_id, player_id, player_name, emoji)
    values (p_event_id, v_game_id, p_player_id, v_name, p_emoji)
    on conflict do nothing;
    return true;
end;
$$;

revoke all on function public.react(uuid, uuid, bigint, text) from public;
grant execute on function public.react(uuid, uuid, bigint, text) to anon, authenticated;

do $$
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        alter publication supabase_realtime add table public.event_reactions;
    end if;
end $$;
