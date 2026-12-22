// Thin wrapper around the Supabase functions in supabase/migrations/.
class Multiplayer {
    constructor(config) {
        const cfg = config || {};
        this.enabled = Boolean(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase);
        this.client = this.enabled ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey) : null;
        this.session = null;   // { playerId, token, gameId, gameCode, playerName, isHost, gameStatus }
        this.channel = null;
    }

    static SESSION_KEY = 'football_mp_session';     // the game on screen now
    static SESSIONS_KEY = 'football_mp_sessions';   // every game this browser is in, newest first
    static MAX_SESSIONS = 12;

    // All the games this browser has joined or hosted.
    loadSessions() {
        try {
            const list = JSON.parse(localStorage.getItem(Multiplayer.SESSIONS_KEY) || '[]');
            const current = this.loadSavedSession();
            // Browsers from before the list existed: start it with the current game.
            if (current && !list.some(s => s.playerId === current.playerId)) list.unshift(current);
            return list;
        } catch {
            return [];
        }
    }

    saveSessions(list) {
        localStorage.setItem(Multiplayer.SESSIONS_KEY, JSON.stringify(list.slice(0, Multiplayer.MAX_SESSIONS)));
    }

    // Drops a game from this browser's list. The player stays in the game; re-joining
    // with the same code and name brings it back.
    forgetSession(playerId) {
        this.saveSessions(this.loadSessions().filter(s => s.playerId !== playerId));
        if (this.session && this.session.playerId === playerId) this.leave();
    }

    // Puts a saved game on screen (no server call; resume() confirms it).
    useSession(saved) {
        this.unsubscribe();
        this.session = { ...saved };
        localStorage.setItem(Multiplayer.SESSION_KEY, JSON.stringify(this.session));
    }

    loadSavedSession() {
        try {
            return JSON.parse(localStorage.getItem(Multiplayer.SESSION_KEY) || 'null');
        } catch {
            return null;
        }
    }

    setSession(row) {
        this.session = {
            playerId: row.player_id,
            token: row.token,
            gameId: row.game_id,
            gameCode: row.game_code,
            playerName: row.player_name,
            isHost: Boolean(row.is_host),
            gameStatus: row.game_status || 'active',
            gameName: row.game_name || (this.session && this.session.gameCode === row.game_code
                ? this.session.gameName : null) || null
        };
        localStorage.setItem(Multiplayer.SESSION_KEY, JSON.stringify(this.session));
        this.rememberSession(this.session);
    }

    rememberSession(session) {
        const list = this.loadSessions().filter(s => s.playerId !== session.playerId && s.gameCode !== session.gameCode);
        list.unshift({ ...session });
        this.saveSessions(list);
    }

    // Changes fields of the game on screen, here and in the list of games.
    updateSession(fields) {
        if (!this.session) return;
        Object.assign(this.session, fields);
        localStorage.setItem(Multiplayer.SESSION_KEY, JSON.stringify(this.session));
        this.saveSessions(this.loadSessions().map(s => s.playerId === this.session.playerId ? { ...s, ...fields } : s));
    }

    leave() {
        this.unsubscribe();
        this.session = null;
        localStorage.removeItem(Multiplayer.SESSION_KEY);
    }

    async rpc(fn, args) {
        const { data, error } = await this.client.rpc(fn, args);
        // The server says "PIN"; players see it as their secret code.
        if (error) throw new Error(error.message.replace(/\bPINs?\b/g, m => m === 'PINs' ? 'secret codes' : 'Secret code'));
        return data;
    }

    // kickoff: when the real game starts (ISO time), or null for "now".
    // redZone: 📺 watching many games at once; phones deal a bigger deck.
    async createGame(name, kickoff = null, redZone = false) {
        const rows = await this.rpc('create_game', {
            p_name: (name || '').trim().slice(0, 60) || 'Football Cards',
            p_kickoff: kickoff,
            p_redzone: Boolean(redZone)
        });
        return rows[0].code;
    }

    // Joins a game, or re-joins it when the name is already taken and the secret code (PIN) matches.
    async join(code, name, pin) {
        const rows = await this.rpc('join_game', { p_code: code, p_name: name, p_pin: pin });
        const row = rows[0];
        if (!row || !row.player_id) {
            throw new Error(`"${name}" was set up with an old secret code. Try a different name.`);
        }
        this.setSession(row);
        return row;
    }

    // Reconnects silently with the token saved in this browser.
    async resume() {
        const saved = this.loadSavedSession();
        if (!this.enabled || !saved) return null;
        const rows = await this.rpc('resume_player', { p_player_id: saved.playerId, p_token: saved.token });
        if (!rows.length) {
            localStorage.removeItem(Multiplayer.SESSION_KEY);
            this.saveSessions(this.loadSessions().filter(s => s.playerId !== saved.playerId));
            this.session = null;
            return null;
        }
        this.setSession(rows[0]);
        return rows[0];
    }

    // events: what happened since the last save, for everyone's play-by-play feed.
    // session: whose save this is (by default the game on screen).
    async saveProgress(score, cardsPlayed, finished, state, events = [], session = this.session) {
        if (!session) return;
        const ok = await this.rpc('save_progress', {
            p_player_id: session.playerId,
            p_token: session.token,
            p_score: score,
            p_cards_played: cardsPlayed,
            p_finished: finished,
            p_state: state,
            p_events: events.length ? events : null
        });
        if (!ok) throw new Error('This browser is no longer signed in to the game. Re-join with the same name.');
    }

    // Host only: move the kickoff time (ISO), start now, or clear it (null).
    async setKickoff(kickoff) {
        const ok = await this.rpc('set_kickoff', {
            p_player_id: this.session.playerId,
            p_token: this.session.token,
            p_kickoff: kickoff
        });
        if (!ok) throw new Error('Only the host can change the kickoff time.');
    }

    // Any player: ends the game for everyone and works out final scores.
    async endGame() {
        const ok = await this.rpc('end_game', {
            p_player_id: this.session.playerId,
            p_token: this.session.token
        });
        if (!ok) throw new Error('Could not end the game. Try again.');
        this.session.gameStatus = 'ended';
    }

    // Whoever ended the game can reopen it for 10 minutes.
    async reopenGame() {
        const ok = await this.rpc('reopen_game', {
            p_player_id: this.session.playerId,
            p_token: this.session.token
        });
        if (!ok) throw new Error('Could not reopen the game. Try again.');
        this.session.gameStatus = 'active';
    }

    // React to someone else's play: 👏 🔥 😂 or 🚩 (doubt it).
    async react(eventId, emoji) {
        await this.rpc('react', {
            p_player_id: this.session.playerId,
            p_token: this.session.token,
            p_event_id: eventId,
            p_emoji: emoji
        });
    }

    // 🔀 Trade Deadline: gives `give` (a card in my saved hand) for a random card from a
    // random other player. Returns { took, partner }, or null if no one has cards.
    async tradeCard(give) {
        const rows = await this.rpc('trade_card', {
            p_player_id: this.session.playerId,
            p_token: this.session.token,
            p_give: give
        });
        if (!rows || !rows.length) return null;
        return { took: rows[0].took, partner: rows[0].partner_name };
    }

    // Posts a chat message to this game's feed; returns its feed event id.
    async sendChat(body) {
        const id = await this.rpc('send_chat', {
            p_player_id: this.session.playerId,
            p_token: this.session.token,
            p_body: body
        });
        if (!id) throw new Error('This browser is no longer signed in to the game. Re-join with the same name.');
        return id;
    }

    async fetchReactions() {
        const { data, error } = await this.client
            .from('event_reactions')
            .select('event_id, player_id, player_name, emoji')
            .eq('game_id', this.session.gameId)
            .limit(1000);
        if (error) throw new Error(error.message);
        return data;
    }

    // The most recent feed events, oldest first.
    async fetchEvents(limit = 100) {
        const { data, error } = await this.client
            .from('game_events')
            .select('id, player_id, player_name, kind, card, points, detail, extra, created_at')
            .eq('game_id', this.session.gameId)
            .order('id', { ascending: false })
            .limit(limit);
        if (error) throw new Error(error.message);
        return data.reverse();
    }

    // Codes of games still being played, newest first (for "Did you mean …?").
    async activeGameCodes() {
        return (await this.activeGames()).map(r => r.code);
    }

    // Games still being played, newest first: { code, name, created_at }.
    // Games with a kickoff time show from when they're set up until 10 hours after
    // kickoff; games without one, for 18 hours after they're opened. So a game
    // nobody ended doesn't linger.
    async activeGames() {
        const now = Date.now();
        const opened = new Date(now - 18 * 3600 * 1000).toISOString();
        const kicked = new Date(now - 10 * 3600 * 1000).toISOString();
        const { data, error } = await this.client
            .from('games')
            .select('code, name, created_at, kickoff_at, redzone, players!players_game_id_fkey(count)')
            .eq('status', 'active')
            .or(`kickoff_at.gte.${kicked},and(kickoff_at.is.null,created_at.gte.${opened})`)
            .order('created_at', { ascending: false })
            .limit(50);
        if (error) throw new Error(error.message);
        return data.map(Multiplayer.withPlayerCount);
    }

    // PostgREST gives the count as players: [{ count }]; flatten it to playerCount.
    static withPlayerCount(g) {
        const { players, ...rest } = g;
        return { ...rest, playerCount: players && players[0] ? players[0].count : undefined };
    }

    // Name and status of particular games: { code, name, status }.
    async gamesByCode(codes) {
        if (!codes.length) return [];
        const { data, error } = await this.client
            .from('games')
            .select('code, name, status, kickoff_at, redzone, players!players_game_id_fkey(count)')
            .in('code', codes);
        if (error) throw new Error(error.message);
        return data.map(Multiplayer.withPlayerCount);
    }

    // Current scores of particular players: { id, score }.
    async playerScores(ids) {
        if (!ids.length) return [];
        const { data, error } = await this.client
            .from('players')
            .select('id, score')
            .in('id', ids);
        if (error) throw new Error(error.message);
        return data;
    }

    async fetchLeaderboard() {
        const { data, error } = await this.client
            .from('players')
            .select('id, name, score, cards_played, finished')
            .eq('game_id', this.session.gameId)
            .order('score', { ascending: false });
        if (error) throw new Error(error.message);
        return data;
    }

    // Everyone's record across finished games: { name, games, wins, beaten, lost, tied, is_me }.
    // Empty before this game's kickoff.
    async seasonStandings() {
        return await this.rpc('season_standings', {
            p_player_id: this.session.playerId,
            p_token: this.session.token
        }) || [];
    }

    // Names people have played under, for the join form: { name, in_game }.
    // Empty unless the code is for a game still being played.
    async pastPlayerNames(code) {
        return await this.rpc('past_player_names', { p_code: code }) || [];
    }

    // Calls onChange whenever any player in this game scores, onGameEnded when
    // the host ends the game, and onEvent for each new play-by-play event.
    subscribe(onChange, onGameEnded, onEvent, onReaction, onGameChange) {
        this.unsubscribe();
        this.channel = this.client
            .channel(`game-${this.session.gameId}`)
            .on('postgres_changes',
                { event: '*', schema: 'public', table: 'players', filter: `game_id=eq.${this.session.gameId}` },
                () => onChange())
            .on('postgres_changes',
                { event: 'UPDATE', schema: 'public', table: 'games', filter: `id=eq.${this.session.gameId}` },
                payload => {
                    if (payload.new && onGameChange) onGameChange(payload.new);
                    if (payload.new && payload.new.status === 'ended' && onGameEnded) onGameEnded();
                })
            .on('postgres_changes',
                { event: 'INSERT', schema: 'public', table: 'game_events', filter: `game_id=eq.${this.session.gameId}` },
                payload => { if (payload.new && onEvent) onEvent(payload.new); })
            .on('postgres_changes',
                { event: 'INSERT', schema: 'public', table: 'event_reactions', filter: `game_id=eq.${this.session.gameId}` },
                payload => { if (payload.new && onReaction) onReaction(payload.new); })
            .subscribe();
    }

    unsubscribe() {
        if (this.channel) {
            this.client.removeChannel(this.channel);
            this.channel = null;
        }
    }
}
