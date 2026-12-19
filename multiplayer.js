// Thin wrapper around the Supabase functions in supabase/migrations/.
class Multiplayer {
    constructor(config) {
        const cfg = config || {};
        this.enabled = Boolean(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase);
        this.client = this.enabled ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey) : null;
        this.session = null;   // { playerId, token, gameId, gameCode, playerName, isHost, gameStatus }
        this.channel = null;
    }

    static SESSION_KEY = 'football_mp_session';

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
            gameStatus: row.game_status || 'active'
        };
        localStorage.setItem(Multiplayer.SESSION_KEY, JSON.stringify(this.session));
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

    async createGame(name) {
        const rows = await this.rpc('create_game', { p_name: name || 'Football Cards' });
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
            return null;
        }
        this.setSession(rows[0]);
        return rows[0];
    }

    // events: what happened since the last save, for everyone's play-by-play feed.
    async saveProgress(score, cardsPlayed, finished, state, events = []) {
        if (!this.session) return;
        const ok = await this.rpc('save_progress', {
            p_player_id: this.session.playerId,
            p_token: this.session.token,
            p_score: score,
            p_cards_played: cardsPlayed,
            p_finished: finished,
            p_state: state,
            p_events: events.length ? events : null
        });
        if (!ok) throw new Error('This browser is no longer signed in to the game. Re-join with the same name.');
    }

    // Host only: ends the game for everyone and works out final scores.
    async endGame() {
        const ok = await this.rpc('end_game', {
            p_player_id: this.session.playerId,
            p_token: this.session.token
        });
        if (!ok) throw new Error('Only the host can end this game.');
        this.session.gameStatus = 'ended';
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
            .select('id, player_id, player_name, kind, card, points, detail, created_at')
            .eq('game_id', this.session.gameId)
            .order('id', { ascending: false })
            .limit(limit);
        if (error) throw new Error(error.message);
        return data.reverse();
    }

    // Codes of games still being played, newest first (for "Did you mean …?").
    async activeGameCodes() {
        const { data, error } = await this.client
            .from('games')
            .select('code')
            .eq('status', 'active')
            .order('created_at', { ascending: false })
            .limit(50);
        if (error) throw new Error(error.message);
        return data.map(r => r.code);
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

    // Calls onChange whenever any player in this game scores, onGameEnded when
    // the host ends the game, and onEvent for each new play-by-play event.
    subscribe(onChange, onGameEnded, onEvent, onReaction) {
        this.unsubscribe();
        this.channel = this.client
            .channel(`game-${this.session.gameId}`)
            .on('postgres_changes',
                { event: '*', schema: 'public', table: 'players', filter: `game_id=eq.${this.session.gameId}` },
                () => onChange())
            .on('postgres_changes',
                { event: 'UPDATE', schema: 'public', table: 'games', filter: `id=eq.${this.session.gameId}` },
                payload => {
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
