// Makes an element: el('p', 'confirm-text', 'Hello').
function el(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

class FootballGame {
    constructor() {
        this.mp = new Multiplayer(window.FOOTBALL_CARDS_CONFIG);
        this.syncInFlight = false;
        this.syncPending = false;
        this.pendingEvents = [];   // feed events waiting to go out with the next save
        this.feedEvents = [];      // play-by-play shown on screen
        this.feedIds = new Set();
        this.reactions = new Map(); // feed event id -> [{ player_id, player_name, emoji }]
        this.reactingTo = null;     // feed event whose emoji picker is open
        this.unread = 0;            // feed events from others not seen yet
        this.activeTab = 'cards';
        this.joinMode = 'join';     // start screen: 'join' or 'host'
        this.liftedId = null;       // card tapped once, waiting for a second tap to play
        this.syncFailed = false;    // last save didn't reach the server
        this.capturePlayMsg = false;
        this.cardTextMode = localStorage.getItem('football_card_text') || 'short';
        this.resetGameState();
        this.loadStats();
        this.init();
    }
    
    resetGameState() {
        this.endedByMe = false;
        this.endedAt = null;
        this.tradedIn = new Map();   // card id -> who it came from, for the "🔀 New from …" tag
        this.kickoffAt = null;   // when this game's cards unlock (ms), or null: right away
        this.score = 0;
        this.comboMultiplier = 1;
        this.cardsPlayed = 0;
        this.hand = [];
        this.playHistory = [];
        this.discardPile = [];
        this.hasStarterDiscardCard = false;
        this.swaps = FootballGame.START_SWAPS;
        this.swapsUsed = 0;
        this.idleSince = null;   // last time this player played a card; null until their first card
        this.finished = false;
        this.version = 0;
        this.tradeSeq = 0;   // the last 🔀 trade (by someone else) this hand includes
        this.lastCallAt = 0;      // when the latest 📣 Last Call was sent (ms), or 0
        this.playOnFrom = 0;      // the Last Call this player has played on past (its time), or 0
        this.cards = this.generateCards();
    }
    
    loadStats() {
        this.personalBest = parseInt(localStorage.getItem('football_best') || '0');
        this.gamesPlayed = parseInt(localStorage.getItem('football_games') || '0');
        this.averageScore = parseInt(localStorage.getItem('football_avg') || '0');
    }
    
    saveStats() {
        localStorage.setItem('football_best', this.personalBest.toString());
        localStorage.setItem('football_games', this.gamesPlayed.toString());
        localStorage.setItem('football_avg', this.averageScore.toString());
    }
    
    async init() {
        document.getElementById('app-version').textContent = FootballGame.APP_VERSION;
        this.setupEventListeners();
        this.renderWelcome();
        await this.resumeMultiplayer();
        sessionStorage.removeItem('fc_back_to_game');
        this.applyInviteLink();
    }

    // ---------- Saving and restoring a game in progress ----------

    static MP_SAVE_KEY = 'football_mp_game';

    // Bump on every deploy: phones running an older copy offer (or do) a refresh.
    static APP_VERSION = '2026-12-28.1';

    // ⭐ Rare and 🏆 legendary cards are jackpots: free to hold when the game ends.
    static isJackpot(card) {
        return card.rarity === 'rare' || card.rarity === 'legendary';
    }

    static endPenalty(card) {
        return FootballGame.isJackpot(card) ? 0 : card.points;
    }

    handPenalty() {
        if (!this.cardsPlayed) return 0;   // never played: the server doesn't score them
        return this.hand.reduce((total, card) => total + FootballGame.endPenalty(card), 0);
    }

    compactCard(card) {
        const { id, name, points, type, rarity, category } = card;
        return { id, name, points, type, rarity, category };
    }

    // The deck: points and copies of each card (every player gets their own deck).
    // Rare plays get 1 copy and big points, so they're a jackpot rather than a card that clogs your hand.
    static CARD_TYPES = [
        { name: 'Touchdown', points: 7, type: 'event', count: 6, rarity: 'common' },
        { name: 'Field Goal', points: 3, type: 'event', count: 6, rarity: 'common' },
        { name: 'Interception', points: 5, type: 'event', count: 3, rarity: 'uncommon', category: 'defensive' },
        { name: 'Turnover', points: 4, type: 'event', count: 3, rarity: 'uncommon', category: 'defensive' },
        { name: 'Any Score', points: 3, type: 'event', count: 3, rarity: 'common' },
        { name: 'Loss of Yards', points: 2, type: 'event', count: 4, rarity: 'common' },
        { name: 'Sack', points: 3, type: 'event', count: 3, rarity: 'common', category: 'defensive' },
        { name: 'Safety', points: 10, type: 'event', count: 1, rarity: 'rare' },
        { name: 'Penalty', points: 2, type: 'event', count: 4, rarity: 'common' },
        { name: 'First Down', points: 1, type: 'event', count: 8, rarity: 'common' },
        { name: 'Punt', points: 1, type: 'event', count: 3, rarity: 'common' },
        { name: 'Running Play', points: 1, type: 'event', count: 11, rarity: 'common' },
        { name: 'Completed Pass', points: 2, type: 'event', count: 9, rarity: 'common' },
        { name: 'Incomplete Pass', points: 2, type: 'event', count: 8, rarity: 'common' },
        { name: 'Timeout', points: 1, type: 'event', count: 6, rarity: 'common' },
        { name: 'Third Down Conversion', points: 3, type: 'event', count: 4, rarity: 'uncommon' },
        { name: 'Double Next', points: 0, type: 'action', count: 3, rarity: 'uncommon' },
        { name: 'Draw Cards', points: 0, type: 'action', count: 3, rarity: 'uncommon' },
        { name: 'Fumble Recovery', points: 4, type: 'event', count: 1, rarity: 'uncommon', category: 'defensive' },
        { name: 'Pick Six', points: 12, type: 'event', count: 1, rarity: 'legendary', category: 'defensive' },
        { name: 'Hail Mary', points: 12, type: 'event', count: 1, rarity: 'legendary' },
        { name: 'Blocked Kick', points: 5, type: 'event', count: 1, rarity: 'rare', category: 'defensive' },
        { name: 'Two-Point Conversion', points: 6, type: 'event', count: 1, rarity: 'rare' },
        { name: 'Red Zone Stop', points: 6, type: 'defensive', count: 1, rarity: 'rare' },
        { name: 'End of Quarter', points: 4, type: 'event', count: 4, rarity: 'uncommon' },
        { name: 'Replay Review', points: 6, type: 'event', count: 1, rarity: 'rare' },
        { name: 'Doinker', points: 12, type: 'event', count: 1, rarity: 'legendary' },
        { name: 'Discard', points: 0, type: 'special', count: 5, rarity: 'uncommon' },
        { name: 'Trade Deadline', points: 0, type: 'special', count: 3, rarity: 'uncommon', category: 'trade' }
    ];

    // Cards renamed since a game was saved: old name -> new name.
    static RENAMED = { 'Challenge Flag': 'Replay Review', "Coach's Challenge": 'Replay Review' };

    // Cards taken out of the game. Saved games drop them when they load.
    static RETIRED = new Set(['Combo Boost']);

    expandCard(card) {
        const name = FootballGame.RENAMED[card.name] || card.name;
        const def = FootballGame.CARD_TYPES.find(t => t.name === name);
        return { ...card, name, points: def ? def.points : card.points, description: this.getCardDescription(name) };
    }

    serializeState() {
        const c = card => this.compactCard(card);
        return {
            v: 1,
            version: this.version,
            score: this.score,
            comboMultiplier: this.comboMultiplier,
            cardsPlayed: this.cardsPlayed,
            hasStarterDiscardCard: this.hasStarterDiscardCard,
            swaps: this.swaps,
            swapsUsed: this.swapsUsed,
            tradeSeq: this.tradeSeq,
            lastCallAt: this.lastCallAt,
            playOnFrom: this.playOnFrom,
            idleSince: this.idleSince,
            finished: this.finished,
            hand: this.hand.map(c),
            cards: this.cards.map(c),
            discardPile: this.discardPile.map(c),
            playHistory: this.playHistory.map(h => ({ ...h, card: c(h.card) }))
        };
    }

    restoreState(state) {
        if (!state || state.v !== 1) return false;
        const e = card => this.expandCard(card);
        this.version = state.version || 0;
        this.score = state.score;
        this.comboMultiplier = state.comboMultiplier;
        this.cardsPlayed = state.cardsPlayed;
        this.hasStarterDiscardCard = state.hasStarterDiscardCard;
        // Saves from before Swaps existed start with one, earned from now.
        this.swaps = Number.isInteger(state.swaps) ? state.swaps : FootballGame.START_SWAPS;
        // Saves from before Swaps existed: the clock runs only if they've played a card.
        this.idleSince = Number.isFinite(state.idleSince) ? state.idleSince
            : state.idleSince === null || !state.cardsPlayed ? null : Date.now();
        this.swapsUsed = Number.isInteger(state.swapsUsed) ? state.swapsUsed : 0;
        this.tradeSeq = Number(state.tradeSeq) || 0;
        this.lastCallAt = Math.max(this.lastCallAt, Number(state.lastCallAt) || 0);
        this.playOnFrom = Math.max(this.playOnFrom, Number(state.playOnFrom) || 0);
        this.finished = Boolean(state.finished);
        const kept = card => !FootballGame.RETIRED.has(card.name);
        this.cards = state.cards.map(e).filter(kept);
        this.discardPile = state.discardPile.map(e).filter(kept);
        // A retired card still in hand is swapped for the top card of the deck.
        this.hand = state.hand.map(e).map(c => kept(c) ? c : this.cards.pop()).filter(Boolean);
        this.playHistory = (state.playHistory || []).map(h => ({ ...h, card: e(h.card) })).filter(h => kept(h.card));
        return true;
    }

    // Each game this browser is in keeps its own local copy.
    static localSaveKey(playerId) {
        return `football_mp_game_${playerId}`;
    }

    readLocalSave(playerId) {
        const own = this.readLocal(FootballGame.localSaveKey(playerId));
        if (own) return own.state;
        const legacy = this.readLocal(FootballGame.MP_SAVE_KEY);   // one shared slot, before multiple games
        return legacy && legacy.playerId === playerId ? legacy.state : null;
    }

    writeLocalSave(playerId, state) {
        localStorage.setItem(FootballGame.localSaveKey(playerId), JSON.stringify({ playerId, state }));
    }

    readLocal(key) {
        try {
            return JSON.parse(localStorage.getItem(key) || 'null');
        } catch {
            return null;
        }
    }

    // Saves after every play: to this browser, then to the server.
    persist() {
        this.updateTopUndo();
        this.version++;
        if (!this.mp.session) {
            this.pendingEvents = [];
            return;
        }
        this.writeLocalSave(this.mp.session.playerId, this.serializeState());
        this.syncToServer();
    }

    // Sends the latest state; if a save is already on its way, sends again once it lands.
    async syncToServer() {
        if (this.syncInFlight) {
            this.syncPending = true;
            return;
        }
        const session = this.mp.session;   // a save always goes to the game it started for
        if (!session) return;
        this.syncInFlight = true;
        this.setSyncStatus('saving…');
        try {
            do {
                if (this.mp.session !== session) return;   // switched games: that game saved locally
                this.syncPending = false;
                const events = this.pendingEvents.splice(0);
                try {
                    await this.mp.saveProgress(this.score, this.cardsPlayed, this.finished,
                                               this.serializeState(), events, session);
                } catch (err) {
                    this.pendingEvents.unshift(...events);   // send them with the next save
                    throw err;
                }
            } while (this.syncPending);
            this.syncFailed = false;
            this.setSyncStatus('✓ saved');
            this.refreshLeaderboard();
        } catch (err) {
            console.error(err);
            if (/has ended/.test(err.message)) {
                this.pendingEvents = [];
                this.setSyncStatus('');
                this.finishMultiplayerGame();
                return;
            }
            this.syncFailed = true;
            this.setSyncStatus('⚠ not saved — will retry', true);
        } finally {
            this.syncInFlight = false;
        }
    }

    setSyncStatus(text, isError = false) {
        const el = document.getElementById('sync-status');
        el.textContent = text;
        el.classList.toggle('error', isError);
    }

    // ---------- Multiplayer ----------

    async resumeMultiplayer() {
        if (!this.mp.enabled || !this.mp.loadSavedSession()) return;
        try {
            const row = await this.mp.resume();
            if (row) {
                this.enterMultiplayerGame(row);
                // Just updated mid-game: go straight back to the game.
                if (sessionStorage.getItem('fc_back_to_game') && !this.finished) this.showScreen('game-screen');
            }
        } catch (err) {
            console.error(err);
            this.showMessage('Could not reach the game server. Playing offline.', 'info');
        }
        this.renderWelcome();
    }

    // Uses whichever copy of the game is newer: this browser's or the server's.
    enterMultiplayerGame(row) {
        const localState = this.readLocalSave(row.player_id);
        const serverState = row.state;
        // Once the game has ended, or someone traded with this player, the server's copy wins.
        const tradedMeanwhile = serverState && localState &&
            (Number(serverState.tradeSeq) || 0) > (Number(localState.tradeSeq) || 0);
        const best = (row.game_status === 'ended' || tradedMeanwhile) && serverState ? serverState : [localState, serverState]
            .filter(Boolean)
            .sort((a, b) => (b.version || 0) - (a.version || 0))[0];

        this.resetGameState();
        this.unread = 0;
        this.reactingTo = null;
        this.syncFailed = false;
        this.syncPending = false;
        this.lastCatchUp = 0;
        this.setSyncStatus('');
        this.updateFeedBadge();
        if (best) {
            this.restoreState(best);
            this.finished = this.finished || row.finished;
            if (best === localState && row.game_status !== 'ended' &&
                (!serverState || localState.version > serverState.version)) {
                this.syncToServer();
            }
        } else {
            this.dealHand();
            this.persist();
        }
        this.displayHand();
        this.updateDisplay();

        document.getElementById('game-code-badge').style.display = '';
        document.getElementById('tab-bar').style.display = '';
        document.body.classList.add('has-tabs');
        this.showTab('cards');
        document.getElementById('game-code-value').textContent = row.game_code;
        document.getElementById('game-top').style.display = '';
        this.updateGameTitle();
        this.kickoffAt = FootballGame.kickoffMs(this.mp.session && this.mp.session.kickoffAt);
        this.updateKickoffBanner();
        this.displayHand();
        this.loadGameName(row.game_code);
        document.getElementById('game-leaderboard-section').style.display = 'block';
        this.refreshLeaderboard();
        this.subscribeLive();
        this.loadFeed();
        this.updateEndGameButton();
        this.renderWelcome();
    }

    // Start screen: "Join a Game" asks for the code; "Host a Game" makes one.
    setJoinMode(mode) {
        this.joinMode = mode;
        const host = mode === 'host';
        document.querySelectorAll('.mode-btn').forEach(btn => {
            const on = btn.dataset.mode === mode;
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-selected', String(on));
        });
        const codeInput = document.getElementById('join-code');
        codeInput.required = !host;
        document.getElementById('join-code-label').style.display = host ? 'none' : '';
        document.getElementById('host-title-label').style.display = host ? '' : 'none';
        document.getElementById('host-kickoff-label').style.display = host ? '' : 'none';
        document.getElementById('host-redzone-label').style.display = host ? '' : 'none';
        const dateEl = document.getElementById('host-date');
        if (host && !dateEl.value) dateEl.value = FootballGame.centralDate(Date.now());
        document.getElementById('join-btn').textContent = host ? 'Create Game' : 'Join Game';
        document.getElementById('join-hint').textContent = host
            ? "You'll get a game code and an invite link to send. Anyone in the game can end it at the final whistle. " +
              'You can host several games at once: each one shows up under Your Games.'
            : 'Rejoining? Enter the same game code and name to pick up where you left off.';
        this.loadPastNames();
    }

    // The screen came back on (or the network did): live updates may have been missed.
    async catchUp() {
        if (!this.mp.session || this.catchingUp) return;
        const now = Date.now();
        if (this.lastCatchUp && now - this.lastCatchUp < 3000) return;
        this.lastCatchUp = now;
        this.catchingUp = true;
        try {
            if (!this.finished) {
                await this.finishMultiplayerGame();   // does nothing unless someone ended it meanwhile
            } else {
                await this.reopenFromServer();   // does nothing unless it was reopened meanwhile
            }
            if (!this.mp.session) return;
            this.tickSwaps();
            this.tickLastCall();
            this.tickKickoff();
            if (this.mp.session) this.loadGameName(this.mp.session.gameCode);   // kickoff may have moved
            // The live connection may have died while asleep: start a fresh one.
            this.subscribeLive();
            if (this.syncFailed || this.pendingEvents.length) this.syncToServer();
            if (!this.finished) this.pickUpTrade(true);
            this.refreshLeaderboard();
            const seen = new Set(this.feedIds);
            await this.loadFeed();
            const missed = this.feedEvents.filter(ev =>
                !seen.has(ev.id) && ev.player_id !== this.mp.session.playerId).length;
            if (missed && this.activeTab !== 'feed' && seen.size) {
                this.unread += missed;
                this.updateFeedBadge();
            }
        } catch (err) {
            console.error(err);
        } finally {
            this.catchingUp = false;
        }
    }

    subscribeLive() {
        this.mp.subscribe(() => this.refreshLeaderboard(), () => this.finishMultiplayerGame(),
                          ev => this.onFeedEvent(ev), r => this.onReaction(r),
                          g => {
                              if ('kickoff_at' in g) this.setKickoff(g.kickoff_at, true);
                              if (g.status === 'active' && this.finished) this.reopenFromServer();
                          });
    }

    async handleJoin(event) {
        event.preventDefault();
        if (this.joinMode === 'host') {
            await this.hostGame();
            return;
        }
        const code = document.getElementById('join-code').value.trim();
        const name = document.getElementById('join-name').value.trim();
        await this.joinGame(code, name);
    }

    // Players join with just a name. The server still wants a PIN, so everyone
    // shares this one: re-joining with the same name restores that player's game.
    static SHARED_PIN = '0000';

    // redZone: given when hosting, where this phone already knows the setting.
    async joinGame(code, name, redZone = null) {
        name = FootballGame.tidyName(name);
        const btn = document.getElementById('join-btn');
        btn.disabled = true;
        try {
            await this.settleSync();   // finish saving the game on screen before switching
            // The game's settings decide the deck, so read them before joining. If they can't be
            // read, don't join: dealing a guess would leave this player with the wrong deck.
            if (redZone === null) {
                const [game] = await this.mp.gamesByCode([String(code).trim().toUpperCase()]).catch(err => {
                    console.error(err);
                    throw new Error('Could not reach the game server, so you haven\'t joined yet. Tap Join Game to try again.');
                });
                redZone = Boolean(game && game.redzone);
            }
            const row = await this.mp.join(code, name, FootballGame.SHARED_PIN);
            this.mp.updateSession({ redZone });
            localStorage.setItem('football_player_name', row.player_name || name);
            this.enterMultiplayerGame(row);
            if (row.game_status === 'ended') {
                this.showMessage(`Game ${row.game_code} is over. Your final score: ${this.score}`, 'info');
            } else if (row.rejoined) {
                this.showMessage(`Welcome back, ${row.player_name}! Score restored: ${this.score}`, 'success');
            } else {
                this.showMessage(`Joined game ${row.game_code}!`, 'success');
            }
            if (!this.finished) this.showScreen('game-screen');
        } catch (err) {
            if (/No game with code/.test(err.message)) {
                await this.suggestGameCode(code);
            } else {
                this.showMessage(err.message, 'info');
            }
        } finally {
            btn.disabled = false;
        }
    }

    // Wrong game code: offer the closest game being played right now.
    async suggestGameCode(typed) {
        const box = document.getElementById('code-suggest');
        const shown = String(typed).toUpperCase() || '(blank)';
        let best = null;
        try {
            const codes = await this.mp.activeGameCodes();
            let bestDist = Infinity;
            for (const c of codes) {           // newest first, so ties go to the newest game
                const d = FootballGame.editDistance(shown, c);
                if (d < bestDist) { best = c; bestDist = d; }
            }
        } catch (err) {
            console.error(err);
        }
        box.innerHTML = '';
        const msg = document.createElement('span');
        box.appendChild(msg);
        if (best) {
            msg.textContent = `No game ${shown}. Did you mean `;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'suggest-btn';
            btn.textContent = best;
            btn.onclick = () => {
                document.getElementById('join-code').value = best;
                box.style.display = 'none';
                document.getElementById('join-form').requestSubmit();
            };
            box.appendChild(btn);
            box.appendChild(document.createTextNode('?'));
        } else {
            msg.textContent = `No game ${shown}, and no games are being played right now. Check the code with the host.`;
        }
        box.style.display = 'block';
    }

    static editDistance(a, b) {
        const row = Array.from({ length: b.length + 1 }, (_, j) => j);
        for (let i = 1; i <= a.length; i++) {
            let prev = row[0];
            row[0] = i;
            for (let j = 1; j <= b.length; j++) {
                const tmp = row[j];
                row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
                prev = tmp;
            }
        }
        return row[b.length];
    }

    async hostGame() {
        const nameEl = document.getElementById('join-name');
        if (!nameEl.reportValidity()) {
            this.showMessage('Enter your name first.', 'info');
            return;
        }
        const btn = document.getElementById('join-btn');
        btn.disabled = true;
        try {
            const titleEl = document.getElementById('host-title');
            const title = titleEl.value.trim();
            const kickoff = this.readHostKickoff();
            if (kickoff === undefined) {
                this.showMessage('Pick a kickoff date as well as the time, or clear the time.', 'info');
                return;
            }
            const redZoneEl = document.getElementById('host-redzone');
            const redZone = redZoneEl.checked;
            const code = await this.mp.createGame(title, kickoff, redZone);
            document.getElementById('join-code').value = code;
            await this.joinGame(code, nameEl.value.trim(), redZone);
            titleEl.value = '';
            redZoneEl.checked = false;
            document.getElementById('host-time').value = '';
            const when = kickoff && Date.parse(kickoff) > Date.now() ? ` for ${FootballGame.formatKickoff(Date.parse(kickoff))}` : '';
            this.showMessage(`${title || `Game ${code}`} created${when} — tap 📨 to send the invite to friends!`, 'special');
        } catch (err) {
            this.showMessage(err.message, 'info');
        } finally {
            btn.disabled = false;
        }
    }

    // ---------- Invite links: ...?code=ABCDE ----------

    inviteUrl(code) {
        const url = new URL(window.location.href);
        url.search = '';
        url.hash = '';
        url.searchParams.set('code', code);
        return url.toString();
    }

    async shareInvite() {
        const code = this.mp.session && this.mp.session.gameCode;
        if (!code) return;
        const url = this.inviteUrl(code);
        const name = this.gameLabel(this.mp.session);
        const when = this.kickoffAt && this.kickoffAt > Date.now() ? `, kickoff ${FootballGame.formatKickoff(this.kickoffAt)}` : '';
        const text = name
            ? `Join my Football Cards game: ${name} (code ${code}${when})`
            : `Join my Football Cards game! Code: ${code}${when}`;
        if (navigator.share) {
            try {
                await navigator.share({ title: 'Football Cards', text, url });
                return;
            } catch (err) {
                if (err.name === 'AbortError') return;  // closed the share sheet
            }
        }
        try {
            await navigator.clipboard.writeText(`${text}\n${url}`);
            this.showMessage('Invite link copied — paste it to your friends!', 'success');
        } catch {
            window.prompt('Copy this invite link:', url);
        }
    }

    // Opening an invite link fills in the game code, so friends only add a name.
    applyInviteLink() {
        const params = new URLSearchParams(window.location.search);
        const code = (params.get('code') || '').trim().toUpperCase();
        if (!code) return;
        params.delete('code');
        const query = params.toString();
        history.replaceState(null, '', window.location.pathname + (query ? `?${query}` : '') + window.location.hash);

        if (!/^[A-Z2-9]{5}$/.test(code) || !this.mp.enabled) return;
        // Already in that game on this phone: open it.
        const mine = this.mp.loadSessions().find(s => s.gameCode === code);
        if (mine) {
            this.openGame(mine);
            return;
        }
        this.showScreen('welcome-screen');
        this.prefillJoin(code);
        this.mp.gamesByCode([code]).then(([g]) => {
            const label = g && this.cleanName(g.name);
            if (g && g.status === 'ended') {
                this.showMessage(`Game ${code}${label ? ` (${label})` : ''} is already over.`, 'info');
            } else {
                this.showMessage(`You're invited to ${label || `game ${code}`}! ` +
                    (document.getElementById('join-name').value ? 'Tap Join Game.' : 'Enter your name and tap Join Game.'), 'special');
            }
        }).catch(err => console.error(err));
    }

    // Fills in the Join form: the code, and the name this phone used last time.
    prefillJoin(code) {
        this.setJoinMode('join');
        document.getElementById('join-code').value = code;
        this.loadPastNames();
        const nameEl = document.getElementById('join-name');
        if (!nameEl.value) nameEl.value = localStorage.getItem('football_player_name') || '';
        document.getElementById('mp-join-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
        (nameEl.value ? document.getElementById('join-btn') : nameEl).focus({ preventScroll: true });
    }

    // ---------- Kickoff times (always Central time) ----------

    static TZ = 'America/Chicago';

    // Year, month, day, hour, minute of a moment, as a clock in Central time shows it.
    static centralParts(ms) {
        const f = new Intl.DateTimeFormat('en-US', { timeZone: FootballGame.TZ, hourCycle: 'h23',
            year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        return Object.fromEntries(f.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    }

    static centralDate(ms) {
        const p = FootballGame.centralParts(ms);
        return `${p.year}-${p.month}-${p.day}`;
    }

    // "2026-12-20" + "11:00" on a Central clock -> that moment (ms), whatever the phone's time zone.
    static centralToMs(date, time) {
        const [y, m, d] = date.split('-').map(Number);
        const [h, mi] = time.split(':').map(Number);
        const wanted = Date.UTC(y, m - 1, d, h, mi);
        let guess = wanted;
        for (let i = 0; i < 3; i++) {
            const p = FootballGame.centralParts(guess);
            guess += wanted - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
        }
        return guess;
    }

    // "Today 11:00 AM CT", "Tomorrow 2:30 PM CT", "Sat, Dec 27 6:30 PM CT".
    static formatKickoff(ms) {
        const time = new Intl.DateTimeFormat('en-US', { timeZone: FootballGame.TZ, hour: 'numeric', minute: '2-digit' })
            .format(new Date(ms));
        const day = FootballGame.centralDate(ms);
        const today = FootballGame.centralDate(Date.now());
        const tomorrow = FootballGame.centralDate(FootballGame.centralToMs(today, '12:00') + 24 * 3600 * 1000);
        const date = day === today ? 'Today' : day === tomorrow ? 'Tomorrow'
            : new Intl.DateTimeFormat('en-US', { timeZone: FootballGame.TZ, weekday: 'short', month: 'short', day: 'numeric' })
                .format(new Date(ms));
        return `${date} ${time} CT`;
    }

    // "in 45 min", "in 2 h 15 min", "in 3 days 4 h"; null once it's passed.
    static countdown(ms) {
        const mins = Math.ceil((ms - Date.now()) / 60000);
        if (mins <= 0) return null;
        if (mins < 60) return `in ${mins} min`;
        const hours = Math.floor(mins / 60);
        if (hours < 24) return `in ${hours} h${mins % 60 ? ` ${mins % 60} min` : ''}`;
        const days = Math.floor(hours / 24);
        return `in ${days} day${days === 1 ? '' : 's'}${hours % 24 ? ` ${hours % 24} h` : ''}`;
    }

    static kickoffMs(iso) {
        const ms = iso ? Date.parse(iso) : NaN;
        return Number.isFinite(ms) ? ms : null;
    }

    // One line for lists and the game screen: "🕐 Sat, Dec 27 6:30 PM CT · in 3 days" or "🟢 Live".
    static kickoffStatus(iso, over = false) {
        if (over) return 'Final';
        const ms = FootballGame.kickoffMs(iso);
        const left = ms && FootballGame.countdown(ms);
        return left ? `🕐 ${FootballGame.formatKickoff(ms)} · ${left}` : '🟢 Live';
    }

    // Cards stay locked until the game's kickoff time.
    beforeKickoff() {
        return Boolean(this.kickoffAt) && Date.now() < this.kickoffAt && !this.finished;
    }

    setKickoff(iso, announce = false) {
        const ms = FootballGame.kickoffMs(iso);
        const changed = ms !== this.kickoffAt;
        const wasLocked = this.beforeKickoff();
        this.kickoffAt = ms;
        if (this.mp.session) this.mp.updateSession({ kickoffAt: iso || null });
        if (changed && announce) {
            if (wasLocked && !this.beforeKickoff()) this.showMessage('🏈 The host started the game. Cards are live!', 'special');
            else if (this.beforeKickoff()) this.showMessage(`🕐 Kickoff moved to ${FootballGame.formatKickoff(ms)}.`, 'info');
        }
        this.updateKickoffBanner();
        if (changed) this.displayHand();
        this.updateSwapButton();
    }

    // Runs every 30 seconds: counts down, and unlocks the cards at kickoff.
    tickKickoff() {
        const locked = this.beforeKickoff();
        if (this.wasLocked && !locked && this.mp.session && !this.finished) {
            this.showMessage('🏈 Kickoff! Your cards are live.', 'special');
            if (navigator.vibrate) navigator.vibrate(60);
            this.displayHand();
            this.updateSwapButton();
            if (this.activeTab === 'board') this.refreshSeason();
        }
        this.wasLocked = locked;
        this.updateKickoffBanner();
        if (document.getElementById('welcome-screen').classList.contains('active') && this.lastLists) {
            this.renderMyGames(...this.lastLists.mine);
            this.renderLiveGames(this.lastLists.live);
        }
    }

    updateKickoffBanner() {
        const box = document.getElementById('kickoff-banner');
        const locked = this.beforeKickoff();
        box.style.display = locked ? '' : 'none';
        this.wasLocked = locked;
        if (!locked) {
            document.getElementById('kickoff-edit').style.display = 'none';
            return;
        }
        document.getElementById('kickoff-text').textContent =
            `🕐 Kickoff ${FootballGame.formatKickoff(this.kickoffAt)} · ${FootballGame.countdown(this.kickoffAt)}`;
        const host = Boolean(this.mp.session && this.mp.session.isHost);
        document.getElementById('kickoff-host').style.display = host ? '' : 'none';
        document.getElementById('kickoff-sub').textContent = host
            ? 'Cards unlock at kickoff. Players can join and chat now. Running late or starting early? Change it below.'
            : 'Cards unlock at kickoff. You can look at your hand and chat now.';
    }

    async startNow() {
        const yes = await this.askConfirm('Start the game now?', 'Everyone\'s cards unlock right away.', 'Start Now');
        if (!yes) return;
        try {
            await this.mp.setKickoff(new Date().toISOString());
            this.setKickoff(new Date(Date.now() - 1000).toISOString());
            this.showMessage('🏈 Game on! Cards are live for everyone.', 'special');
        } catch (err) {
            this.showMessage(err.message, 'info');
        }
    }

    openKickoffEdit() {
        const edit = document.getElementById('kickoff-edit');
        edit.style.display = edit.style.display === 'none' ? '' : 'none';
        if (this.kickoffAt) {
            const p = FootballGame.centralParts(this.kickoffAt);
            document.getElementById('kickoff-edit-date').value = `${p.year}-${p.month}-${p.day}`;
            document.getElementById('kickoff-edit-time').value = `${String(+p.hour % 24).padStart(2, '0')}:${p.minute}`;
        }
    }

    async saveKickoffEdit() {
        const date = document.getElementById('kickoff-edit-date').value;
        const time = document.getElementById('kickoff-edit-time').value;
        if (!date || !time) {
            this.showMessage('Pick a date and a time (Central).', 'info');
            return;
        }
        const ms = FootballGame.centralToMs(date, time);
        try {
            await this.mp.setKickoff(new Date(ms).toISOString());
            this.setKickoff(new Date(ms).toISOString());
            document.getElementById('kickoff-edit').style.display = 'none';
            this.showMessage(ms > Date.now() ? `Kickoff set for ${FootballGame.formatKickoff(ms)}.` : '🏈 Game on! Cards are live.', 'success');
        } catch (err) {
            this.showMessage(err.message, 'info');
        }
    }

    // Host form: the kickoff time typed in, as an ISO time; undefined if it's incomplete.
    readHostKickoff() {
        const date = document.getElementById('host-date').value;
        const time = document.getElementById('host-time').value;
        if (!time) return null;   // no time: cards are live right away
        if (!date) return undefined;
        return new Date(FootballGame.centralToMs(date, time)).toISOString();
    }

    // ---------- Several games on one phone ----------

    // A game's own name, or null when it has the default one.
    cleanName(name) {
        const n = (name || '').trim();
        return n && n !== 'Football Cards' ? n : null;
    }

    gameLabel(session) {
        return session ? this.cleanName(session.gameName) : null;
    }

    async loadGameName(code) {
        try {
            const [g] = await this.mp.gamesByCode([code]);
            if (g && this.mp.session && this.mp.session.gameCode === code) {
                this.mp.updateSession({ gameName: g.name, redZone: Boolean(g.redzone) });
                this.updateGameTitle();
                this.setKickoff(g.kickoff_at);
            }
        } catch (err) {
            console.error(err);
        }
    }

    updateGameTitle() {
        const s = this.mp.session;
        document.getElementById('game-title').textContent = s ? (s.redZone ? '📺 ' : '') + (this.gameLabel(s) || `Game ${s.gameCode}`) : '';
    }

    // Waits for a save on its way, so switching games can't lose it.
    async settleSync() {
        if (this.mp.session && (this.syncFailed || this.pendingEvents.length) && !this.syncInFlight) {
            this.syncToServer();
        }
        for (let i = 0; i < 40 && this.syncInFlight; i++) {
            await new Promise(r => setTimeout(r, 200));
        }
        this.pendingEvents = [];   // anything still unsent stays in that game's local save
    }

    // Opens one of this phone's games.
    async openGame(saved) {
        if (this.mp.session && this.mp.session.playerId === saved.playerId) {
            this.continueGame();
            return;
        }
        await this.settleSync();
        this.mp.useSession(saved);
        try {
            const row = await this.mp.resume();
            if (!row) {
                this.showMessage('That game is no longer available on this phone. Re-join it with the code and your name.', 'info');
                this.leaveScreenState();
                this.renderWelcome();
                return;
            }
            this.enterMultiplayerGame(row);
            this.showScreen('game-screen');
            if (this.finished) this.showTab('board');
        } catch (err) {
            console.error(err);
            this.showMessage('Could not reach the game server. Try again in a moment.', 'info');
        }
    }

    // Tap ✕ on a game in the list: take it off this phone.
    async forgetGame(saved) {
        const label = this.gameLabel(saved) || `game ${saved.gameCode}`;
        const live = saved.gameStatus !== 'ended';
        const yes = await this.askConfirm(`Remove ${label}?`,
            (live ? 'You stay in the game with your score and cards. ' : '') +
            `To get it back, join code ${saved.gameCode} with the name ${saved.playerName}.`, 'Remove');
        if (!yes) return;
        if (this.mp.session && this.mp.session.playerId === saved.playerId) {
            await this.settleSync();
            this.mp.forgetSession(saved.playerId);
            this.leaveScreenState();
        } else {
            this.mp.forgetSession(saved.playerId);
        }
        this.renderWelcome();
    }

    // ---------- Play-by-play feed ----------

    // Feed icons: 🌟 for legendary cards, 🛡️ for defensive ones.
    static LEGENDARY = new Set(FootballGame.CARD_TYPES.filter(t => t.rarity === 'legendary').map(t => t.name));
    static DEFENSIVE = new Set(FootballGame.CARD_TYPES.filter(t => t.category === 'defensive' || t.type === 'defensive').map(t => t.name));

    queueEvent(kind, card, points, detail = '') {
        if (!this.mp.session) return;
        this.pendingEvents.push({ kind, card, points, detail });
    }

    async loadFeed() {
        document.getElementById('feed-section').style.display = 'block';
        try {
            const [events, reactions] = await Promise.all([this.mp.fetchEvents(), this.mp.fetchReactions()]);
            this.feedEvents = [];
            this.feedIds = new Set();
            this.reactions = new Map();
            events.forEach(ev => this.addFeedEvent(ev));
            reactions.forEach(r => this.addReaction(r));
            this.renderFeed();
            this.updateTicker(false);
            if (this.refillsStopped()) this.displayHand();   // a Last Call went out while away
        } catch (err) {
            console.error(err);
        }
    }

    addFeedEvent(ev) {
        if (this.feedIds.has(ev.id)) return false;
        this.feedIds.add(ev.id);
        this.feedEvents.push(ev);
        if (this.feedEvents.length > 150) this.feedEvents.shift();
        this.noteLastCall(ev);
        return true;
    }

    // A new event arrived live: add it to the feed, and pop up the ones worth interrupting for.
    onFeedEvent(ev) {
        if (!this.addFeedEvent(ev)) return;
        if (ev.kind === 'trade' && this.tradeIsWithMe(ev)) this.pickUpTrade(false, ev);
        if (FootballGame.isLastCall(ev)) this.displayHand();
        this.renderFeed();
        const mine = this.mp.session && ev.player_id === this.mp.session.playerId;
        if (!mine && this.activeTab !== 'feed') {
            this.unread++;
            this.updateFeedBadge();
        }
        this.updateTicker(true);
        const toast = this.feedToast(ev, mine);
        if (toast) {
            this.showMessage(toast.text, toast.type);
            if (toast.type === 'special' && navigator.vibrate) navigator.vibrate(40);
        }
    }

    // ---------- Tabs, ticker and reactions ----------

    showTab(name) {
        this.activeTab = name;
        document.querySelectorAll('#game-screen .tab-panel').forEach(p => {
            p.classList.toggle('active', p.dataset.panel === name);
        });
        document.querySelectorAll('#tab-bar .tab').forEach(t => {
            t.classList.toggle('active', t.dataset.tab === name);
        });
        if (name === 'feed') {
            this.unread = 0;
            this.updateFeedBadge();
        }
        if (name === 'board') this.refreshSeason();
        window.scrollTo({ top: 0 });
    }

    updateFeedBadge() {
        const badge = document.getElementById('feed-badge');
        badge.textContent = this.unread > 9 ? '9+' : String(this.unread);
        badge.style.display = this.unread > 0 ? '' : 'none';
    }

    // One line in the scoreboard bar showing the latest play by anyone.
    updateTicker(flash) {
        const ticker = document.getElementById('ticker');
        const last = this.feedEvents[this.feedEvents.length - 1];
        if (!last || !this.mp.session) {
            ticker.style.display = 'none';
            return;
        }
        ticker.textContent = '📣 ' + this.describeEvent(last, last.player_id === this.mp.session.playerId);
        ticker.style.display = '';
        if (flash) {
            ticker.classList.remove('flash');
            void ticker.offsetWidth;   // restart the animation
            ticker.classList.add('flash');
        }
    }

    addReaction(r) {
        const list = this.reactions.get(r.event_id) || [];
        if (list.some(x => x.player_id === r.player_id && x.emoji === r.emoji)) return false;
        list.push(r);
        this.reactions.set(r.event_id, list);
        return true;
    }

    static REACTIONS = ['👏', '🔥', '😂', '🚩'];

    // Someone reacted live. Tell the player whose play it was.
    onReaction(r) {
        if (!this.addReaction(r)) return;
        this.renderFeed();
        const myId = this.mp.session && this.mp.session.playerId;
        const ev = this.feedEvents.find(e => e.id === r.event_id);
        if (!ev || ev.player_id !== myId || r.player_id === myId) return;
        const what = ev.card ? `your ${ev.card}` : {
            lead: 'your lead', chain: 'your chain bonus', milestone: 'your milestone',
            join: 'you joining', undo: 'your undo', discard: 'your discard', end_penalty: 'your penalty',
            chat: 'your message', swap: 'your swap'
        }[ev.kind] || 'your play';
        const text = {
            '👏': `👏 ${r.player_name} applauds ${what}`,
            '🔥': `🔥 ${r.player_name}: ${what} is on fire`,
            '😂': `😂 ${r.player_name} is laughing at ${what}`,
            '🚩': `🚩 ${r.player_name} doesn't buy ${what}`
        }[r.emoji];
        this.showMessage(text, r.emoji === '🚩' ? 'info' : 'success');
        if (navigator.vibrate) navigator.vibrate(r.emoji === '🚩' ? [30, 60, 30] : 30);
    }

    async sendChat(text) {
        const body = String(text || '').trim();
        if (!body || !this.mp.session) return;
        const input = document.getElementById('chat-input');
        const send = document.getElementById('chat-send');
        send.disabled = true;
        try {
            const id = await this.mp.sendChat(body);
            if (input.value.trim() === body) input.value = '';
            // Show it now; the live update for the same id is then ignored.
            if (id && this.addFeedEvent({
                id, player_id: this.mp.session.playerId, player_name: this.mp.session.playerName,
                kind: 'chat', card: null, points: 0, detail: body.slice(0, 200), created_at: new Date().toISOString()
            })) {
                this.renderFeed();
                this.updateTicker(false);
            }
            return true;
        } catch (err) {
            this.showMessage(err.message, 'info');
            return false;
        } finally {
            send.disabled = false;
        }
    }

    async sendReaction(eventId, emoji) {
        this.reactingTo = null;
        const myId = this.mp.session.playerId;
        // Show it straight away; the live update will match it.
        this.addReaction({ event_id: eventId, player_id: myId, player_name: this.mp.session.playerName, emoji });
        this.renderFeed();
        try {
            await this.mp.react(eventId, emoji);
        } catch (err) {
            this.showMessage(err.message, 'info');
        }
    }

    ptsLabel(n) {
        return `${n} ${Math.abs(n) === 1 ? 'pt' : 'pts'}`;
    }

    // "🥇", "🥈", "🥉", then "4th", "5th"...
    static placeLabel(place) {
        const n = Number(place);
        return n >= 1 && n <= 3 ? ['🥇', '🥈', '🥉'][n - 1] : FootballGame.ordinal(n);
    }

    // 1st, 2nd, 3rd, 4th, 11th, 12th, 21st...
    static ordinal(n) {
        const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th';
        return `${n}${suffix}`;
    }

    formatPoints(n) {
        return n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '';
    }

    // Text for one feed line, e.g. "Sam played 🌟 Pick Six +24 (2×)".
    describeEvent(ev, mine) {
        const who = mine ? 'You' : ev.player_name;
        const pts = this.formatPoints(ev.points);
        const icon = FootballGame.LEGENDARY.has(ev.card) ? '🌟 ' : FootballGame.DEFENSIVE.has(ev.card) ? '🛡️ ' : '';
        const detail = ev.detail ? ` (${ev.detail})` : '';
        switch (ev.kind) {
            case 'join': return `👋 ${who} joined the game`;
            case 'play': return `${who} played ${icon}${ev.card}${pts ? ' ' + pts : ''}${detail}`;
            case 'undo': return `↶ ${who} undid ${ev.card}${pts ? ' ' + pts : ''}`;
            case 'discard': return `🗑️ ${who} discarded ${ev.card}`;
            case 'swap': return `🔄 ${who} swapped ${ev.detail}`;
            case 'chat': return `💬 ${who}: ${ev.detail}`;
            case 'milestone': return `🎯 ${who} hit ${ev.detail} ${pts}`;
            case 'chain': return `🔗 ${who}: ${ev.detail} ${pts}`;   // games played before the chain was removed
            case 'lead': return `👑 ${mine ? 'You' : ev.player_name} took the lead with ${ev.points}`;
            case 'end_penalty': return `🃏 ${who} lost ${Math.abs(ev.points)} for ${ev.detail} left in hand`;
            case 'game_end': return `🏁 ${mine ? 'You' : ev.player_name} ended the game`;
            case 'trade': {
                const me = this.mp.session && (ev.detail || '').toLowerCase() === this.mp.session.playerName.toLowerCase();
                const x = ev.extra;   // { gave, took }: card names (trades from Dec 20, 2026 on)
                if (!x) return `🔀 ${who} played Trade Deadline: swapped a random card with ${me ? 'you' : ev.detail}`;
                if (mine) return `🔀 You played Trade Deadline on ${ev.detail}: your ${x.gave} ⇄ their ${x.took}`;
                if (me) return `🔀 ${ev.player_name} played Trade Deadline on you: you lost ${x.took}, got ${x.gave}`;
                return `🔀 ${who} played Trade Deadline on ${ev.detail}: ${ev.player_name}'s ${x.gave} ⇄ ${ev.detail}'s ${x.took}`;
            }
            case 'final_score':
                if (ev.detail === 'dnp') return `🪑 ${mine ? 'You' : ev.player_name} didn't play`;
                return `${FootballGame.placeLabel(ev.detail)} ${mine ? 'You' : ev.player_name}: ${this.ptsLabel(ev.points)}`;
            case 'winner':
                return Number(ev.detail) > 1
                    ? `🏆 It's a tie! Congratulations ${ev.player_name}, ${this.ptsLabel(ev.points)} each!`
                    : mine ? `🏆 Congratulations, you won with ${this.ptsLabel(ev.points)}!`
                           : `🏆 Congratulations ${ev.player_name}! Winner with ${this.ptsLabel(ev.points)}!`;
            default: return `${who}: ${ev.kind}`;
        }
    }

    // Pop-ups: big plays, undos, joins and lead changes by others; your own lead changes.
    // Small plays (under 5 points, no multiplier) only go in the feed, so a busy drive isn't a wall of pop-ups.
    feedToast(ev, mine) {
        if (ev.kind === 'end_penalty' || ev.kind === 'game_end' || ev.kind === 'final_score') return null;   // the results box covers these
        if (ev.kind === 'winner') return { text: this.describeEvent(ev, mine), type: 'special' };
        if (ev.kind === 'trade') return mine || this.tradeIsWithMe(ev) ? null : { text: this.describeEvent(ev, false), type: 'info' };
        if (mine) {
            return ev.kind === 'lead' ? { text: '👑 You took the lead!', type: 'special' } : null;
        }
        const text = this.describeEvent(ev, false);
        switch (ev.kind) {
            case 'chat':
                return this.activeTab === 'feed' ? null : { text, type: 'chat' };
            case 'lead':
                return { text, type: 'special' };
            case 'join':
            case 'undo':
                return { text, type: 'info' };
            case 'play': {
                const big = ev.points >= 5 || FootballGame.LEGENDARY.has(ev.card) || Boolean(ev.detail);
                if (!big) return null;
                return { text, type: FootballGame.LEGENDARY.has(ev.card) || ev.points >= 10 ? 'special' : 'success' };
            }
            default:
                return null;
        }
    }

    setFeedFilter(filter) {
        this.feedFilter = filter;
        document.querySelectorAll('.feed-filter-btn').forEach(btn => {
            const on = btn.dataset.filter === filter;
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-selected', String(on));
        });
        this.renderFeed();
    }

    renderFeed() {
        const list = document.getElementById('play-feed');
        list.innerHTML = '';
        const filter = this.feedFilter || 'all';
        const myId = this.mp.session && this.mp.session.playerId;
        const shown = this.feedEvents.filter(ev => {
            if (filter === 'mine') return ev.kind !== 'chat' && (ev.player_id === myId || (ev.kind === 'trade' && this.tradeIsWithMe(ev)));
            return filter === 'all' || ev.kind === 'trade' ||   // trades show in Chat and Plays
                (filter === 'chat' ? ev.kind === 'chat' : ev.kind !== 'chat');
        });
        if (!shown.length) {
            const empty = document.createElement('li');
            empty.className = 'feed-empty';
            empty.textContent = filter === 'chat' ? 'No messages yet. Say something!'
                : filter === 'plays' ? 'Plays will show up here as they happen.'
                : filter === 'mine' ? 'Your plays, discards, swaps and trades will show up here.'
                : 'Plays and chat will show up here as they happen.';
            list.appendChild(empty);
            return;
        }
        [...shown].reverse().forEach(ev => {
            const li = document.createElement('li');
            li.className = `feed-item feed-${ev.kind}`;
            if (ev.player_id === myId) li.classList.add('me');
            if (ev.points < 0) li.classList.add('negative');
            if (FootballGame.LEGENDARY.has(ev.card)) li.classList.add('legendary');
            const time = document.createElement('span');
            time.className = 'feed-time';
            time.textContent = new Date(ev.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
            const text = document.createElement('span');
            text.className = 'feed-text';
            if (ev.kind === 'chat') {
                const name = document.createElement('b');
                name.className = 'chat-name';
                name.textContent = ev.player_id === myId ? 'You' : ev.player_name;
                text.append('💬 ', name, ' ' + ev.detail);
            } else {
                text.textContent = this.describeEvent(ev, ev.player_id === myId);
            }
            li.append(time, text);

            const reactions = this.reactions.get(ev.id) || [];
            if (reactions.length) {
                const row = document.createElement('div');
                row.className = 'feed-reactions';
                FootballGame.REACTIONS.forEach(emoji => {
                    const who = reactions.filter(r => r.emoji === emoji);
                    if (!who.length) return;
                    const chip = document.createElement('span');
                    chip.className = 'reaction-count' + (emoji === '🚩' ? ' flag' : '');
                    chip.textContent = `${emoji} ${who.length}`;
                    chip.title = who.map(r => r.player_name).join(', ');
                    row.appendChild(chip);
                });
                li.appendChild(row);
            }

            // Tap someone else's play to react.
            if (ev.player_id !== myId && ev.kind !== 'game_end' && ev.kind !== 'final_score') {
                li.onclick = () => {
                    this.reactingTo = this.reactingTo === ev.id ? null : ev.id;
                    this.renderFeed();
                };
                if (this.reactingTo === ev.id) {
                    const picker = document.createElement('div');
                    picker.className = 'reaction-picker';
                    FootballGame.REACTIONS.forEach(emoji => {
                        const btn = document.createElement('button');
                        btn.type = 'button';
                        btn.textContent = emoji;
                        btn.setAttribute('aria-label', emoji === '🚩' ? 'Doubt it' : `React ${emoji}`);
                        btn.onclick = (e) => {
                            e.stopPropagation();
                            this.sendReaction(ev.id, emoji);
                        };
                        picker.appendChild(btn);
                    });
                    li.appendChild(picker);
                }
            }
            list.appendChild(li);
        });
    }

    // Clears the game screen when no game is open.
    leaveScreenState() {
        this.mp.leave();
        this.resetGameState();
        document.getElementById('game-code-badge').style.display = 'none';
        document.getElementById('game-leaderboard-section').style.display = 'none';
        document.getElementById('season-section').style.display = 'none';
        document.getElementById('feed-section').style.display = 'none';
        this.feedEvents = [];
        this.feedIds = new Set();
        this.reactions = new Map();
        this.unread = 0;
        this.pendingEvents = [];
        document.getElementById('tab-bar').style.display = 'none';
        document.getElementById('ticker').style.display = 'none';
        document.getElementById('standings-line').style.display = 'none';
        document.body.classList.remove('has-tabs');
        this.showTab('cards');
        document.getElementById('game-top').style.display = 'none';
        this.updateEndGameButton();
    }

    async refreshLeaderboard() {
        if (!this.mp.session) return;
        try {
            this.renderLeaderboard(await this.mp.fetchLeaderboard());
        } catch (err) {
            console.error(err);
        }
    }

    // One-line summary at the top of the game screen, e.g. "2nd of 5 · leader: Sam 24".
    renderStandings(rows) {
        const el = document.getElementById('standings-line');
        rows = rows.filter(r => !FootballGame.didNotPlay(r));
        const me = this.mp.session && rows.find(r => r.id === this.mp.session.playerId);
        if (!me) {
            el.style.display = 'none';
            return;
        }
        const ordinal = FootballGame.ordinal;
        const rank = 1 + rows.filter(r => r.score > me.score).length;
        const tied = rows.some(r => r.id !== me.id && r.score === me.score);

        // Short enough to fit the scoreboard bar on a phone.
        let text;
        if (rows.length === 1) {
            text = me.finished ? 'final' : 'invite friends';
        } else if (rows.every(r => r.score === rows[0].score)) {
            text = `all ${rows.length} tied`;
        } else if (rank === 1 && tied) {
            text = `tied 1st/${rows.length}`;
        } else if (rank === 1) {
            const runnerUp = rows.find(r => r.id !== me.id);
            text = `1st/${rows.length} · up ${me.score - runnerUp.score}`;
        } else {
            const leader = rows[0];
            text = `${tied ? 'T-' : ''}${ordinal(rank)}/${rows.length} · ${leader.name} ${leader.score}`;
        }
        el.textContent = `🏆 ${text} ›`;
        el.title = `${ordinal(rank)} of ${rows.length}. Leader: ${rows[0].name} ${rows[0].score}.`;
        el.style.display = '';
    }

    // In a finished game, someone who never played a card isn't scored or ranked.
    static didNotPlay(row) {
        return row.finished && !row.cards_played;
    }

    renderLeaderboard(rows) {
        rows = [...rows].sort((a, b) => FootballGame.didNotPlay(a) - FootballGame.didNotPlay(b));   // last, whatever their score
        this.renderStandings(rows);
        const container = document.getElementById('game-leaderboard');
        container.innerHTML = '';
        if (!rows.length) {
            container.appendChild(el('div', 'leaderboard-empty', 'No players yet'));
            return;
        }
        rows.forEach(row => {
            const div = el('div', 'leaderboard-row');
            if (this.mp.session && row.id === this.mp.session.playerId) div.classList.add('me');
            // Tied scores share a rank (1, 2, 2, 4), matching the standings line.
            const out = FootballGame.didNotPlay(row);
            const rank = el('span', 'leaderboard-rank',
                out ? '–' : String(1 + rows.filter(r => !FootballGame.didNotPlay(r) && r.score > row.score).length));
            const name = el('span', 'leaderboard-name', row.name);
            name.appendChild(el('div', 'leaderboard-meta', out ? 'didn\'t play' : `${row.cards_played} cards${row.finished ? ' · final' : ''}`));
            div.append(rank, name, el('span', 'leaderboard-score', out ? '–' : String(row.score)));
            container.appendChild(div);
        });
    }

    // ---------- 📊 Season standings (Board tab, once the game has kicked off) ----------

    static SEASON_MIN_GAMES = 3;

    async refreshSeason() {
        const session = this.mp.session;
        const box = document.getElementById('season-section');
        if (!session || this.beforeKickoff()) {
            box.style.display = 'none';
            return;
        }
        try {
            const rows = await this.mp.seasonStandings();
            if (this.mp.session && this.mp.session.playerId === session.playerId) this.renderSeason(rows);
        } catch (err) {
            console.error(err);   // keep whatever is showing
        }
    }

    // Share of opponents beaten, 0 to 1; a tie counts as half.
    static seasonPct(r) {
        return (r.beaten + r.tied / 2) / (r.beaten + r.lost + r.tied);
    }

    renderSeason(rows) {
        const box = document.getElementById('season-section');
        const table = document.getElementById('season-table');
        table.innerHTML = '';
        box.style.display = rows.length ? '' : 'none';
        const pct = FootballGame.seasonPct;
        const sorted = [...rows].sort((a, b) => pct(b) - pct(a) || b.games - a.games || a.name.localeCompare(b.name));
        const ranked = sorted.filter(r => r.games >= FootballGame.SEASON_MIN_GAMES);
        const fresh = sorted.filter(r => r.games < FootballGame.SEASON_MIN_GAMES);
        const addRow = (r, rank) => {
            const div = el('div', 'leaderboard-row' + (r.is_me ? ' me' : ''));
            const name = el('span', 'leaderboard-name', r.name);
            const faced = r.beaten + r.lost + r.tied;
            name.appendChild(el('div', 'leaderboard-meta season-meta',
                `Beat ${r.beaten} of ${faced} opponent${faced === 1 ? '' : 's'}${r.tied ? ` (tied ${r.tied})` : ''}` +
                ` · won ${r.wins} of ${r.games} game${r.games === 1 ? '' : 's'}`));
            div.append(el('span', 'leaderboard-rank', rank), name,
                el('span', 'leaderboard-score', rank ? `${Math.round(pct(r) * 100)}%` : ''));
            table.appendChild(div);
        };
        ranked.forEach(r => addRow(r, String(1 + ranked.filter(o => pct(o) > pct(r)).length)));
        if (fresh.length) {
            table.appendChild(el('div', 'season-subhead', `Just getting started (under ${FootballGame.SEASON_MIN_GAMES} games)`));
            fresh.forEach(r => addRow(r, ''));
        }
    }

    // ---------- Your name: type it, or pick one used before ----------

    // Past names load once there's a whole game code to show.
    async loadPastNames() {
        const code = this.joinMode === 'host' ? '' : document.getElementById('join-code').value.trim().toUpperCase();
        if (code === this.namesCode) return;
        this.namesCode = code;
        this.pastNames = [];
        this.closeNameList();
        document.getElementById('name-toggle').style.display = 'none';
        if (!this.mp.enabled || !/^[A-Z0-9]{5}$/.test(code)) return;
        try {
            const names = await this.mp.pastPlayerNames(code);
            if (code !== this.namesCode) return;   // the code changed meanwhile
            this.pastNames = names;
            document.getElementById('name-toggle').style.display = names.length ? '' : 'none';
            if (document.activeElement === document.getElementById('join-name')) this.openNameList();
        } catch (err) {
            console.error(err);   // typing a name still works
            if (code === this.namesCode) this.namesCode = null;
        }
    }

    // filter: what's been typed; blank shows every name.
    openNameList(filter = '') {
        const list = document.getElementById('name-list');
        const input = document.getElementById('join-name');
        const typed = FootballGame.tidyName(filter).toLowerCase();
        const names = (this.pastNames || []).filter(n => n.name.toLowerCase().includes(typed));
        list.innerHTML = '';
        if (!names.length) {
            this.closeNameList();
            return;
        }
        names.forEach(n => {
            const btn = el('button', 'name-option', n.name);
            btn.type = 'button';
            btn.setAttribute('role', 'option');
            btn.setAttribute('aria-selected', String(n.name.toLowerCase() === FootballGame.tidyName(input.value).toLowerCase()));
            if (n.in_game) btn.appendChild(el('small', '', 'already in this game'));
            btn.onclick = () => {
                input.value = n.name;
                this.closeNameList();
            };
            list.appendChild(btn);
        });
        list.style.display = '';
        input.setAttribute('aria-expanded', 'true');
    }

    closeNameList() {
        document.getElementById('name-list').style.display = 'none';
        document.getElementById('join-name').setAttribute('aria-expanded', 'false');
    }

    // " Mary  Ann " -> "Mary Ann", so one person's games stay together.
    static tidyName(name) {
        return String(name || '').trim().replace(/\s+/g, ' ');
    }

    setupNameField() {
        const field = document.getElementById('name-field');
        const input = document.getElementById('join-name');
        const isOpen = () => input.getAttribute('aria-expanded') === 'true';
        input.addEventListener('focus', () => this.openNameList());
        input.addEventListener('input', () => this.openNameList(input.value));
        document.getElementById('name-toggle').onclick = () => isOpen() ? this.closeNameList() : this.openNameList();
        field.addEventListener('keydown', e => {
            if (e.key === 'Escape') this.closeNameList();
            if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || !(this.pastNames || []).length) return;
            e.preventDefault();
            if (!isOpen()) this.openNameList();
            const options = [...document.querySelectorAll('#name-list .name-option')];
            const next = options.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
            if (options[next]) options[next].focus();
        });
        // Tapping or tabbing anywhere else closes the list.
        document.addEventListener('pointerdown', e => { if (!field.contains(e.target)) this.closeNameList(); });
        field.addEventListener('focusout', e => {
            if (e.relatedTarget && !field.contains(e.relatedTarget)) this.closeNameList();
        });
        document.getElementById('join-code').addEventListener('input', () => this.loadPastNames());
    }

    // Start screen: your games, games happening now, and the Join / Host form.
    renderWelcome() {
        const enabled = this.mp.enabled;
        document.getElementById('mp-join-panel').style.display = enabled ? 'block' : 'none';
        const nameEl = document.getElementById('join-name');
        if (!nameEl.value) nameEl.value = localStorage.getItem('football_player_name') || '';
        if (!enabled) return;
        this.renderMyGames(this.mp.loadSessions(), {}, {});
        this.refreshGameLists();
    }

    // Fetches names, statuses, scores and live games, then redraws both lists.
    async refreshGameLists() {
        const seq = (this.listSeq = (this.listSeq || 0) + 1);
        const sessions = this.mp.loadSessions();
        try {
            const [games, scores, live] = await Promise.all([
                this.mp.gamesByCode(sessions.map(s => s.gameCode)),
                this.mp.playerScores(sessions.map(s => s.playerId)),
                this.mp.activeGames()
            ]);
            if (seq !== this.listSeq) return;   // a newer refresh is on its way
            const byCode = Object.fromEntries(games.map(g => [g.code, g]));
            const scoreById = Object.fromEntries(scores.map(p => [p.id, p.score]));
            // Keep names and statuses on this phone too, for when the server can't be reached.
            const updated = sessions.map(s => byCode[s.gameCode] ? { ...s, gameName: byCode[s.gameCode].name,
                gameStatus: byCode[s.gameCode].status, kickoffAt: byCode[s.gameCode].kickoff_at,
                redZone: Boolean(byCode[s.gameCode].redzone) } : s);
            this.mp.saveSessions(updated);
            const others = live.filter(g => !sessions.some(s => s.gameCode === g.code));
            this.lastLists = { mine: [updated, byCode, scoreById], live: others };
            this.renderMyGames(updated, byCode, scoreById);
            this.renderLiveGames(others);
        } catch (err) {
            console.error(err);
        }
    }

    renderMyGames(sessions, byCode, scoreById) {
        const panel = document.getElementById('my-games-panel');
        const list = document.getElementById('my-games-list');
        panel.style.display = sessions.length ? 'block' : 'none';
        list.innerHTML = '';
        // Live games, then upcoming ones by kickoff, then finished ones.
        const ended = s => (byCode[s.gameCode] ? byCode[s.gameCode].status : s.gameStatus) === 'ended';
        const kick = s => FootballGame.kickoffMs(byCode[s.gameCode] ? byCode[s.gameCode].kickoff_at : s.kickoffAt) || 0;
        const rank = s => ended(s) ? 2 : kick(s) > Date.now() ? 1 : 0;
        [...sessions].sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? kick(a) - kick(b) : 0)).forEach(s => {
            const over = ended(s);
            const current = this.mp.session && this.mp.session.playerId === s.playerId;
            const row = document.createElement('div');
            row.className = 'game-row' + (over ? ' over' : '') + (current ? ' current' : '');
            const info = document.createElement('div');
            info.className = 'game-row-info';
            const title = document.createElement('div');
            title.className = 'game-row-title';
            title.textContent = this.cleanName(byCode[s.gameCode] ? byCode[s.gameCode].name : s.gameName) || `Game ${s.gameCode}`;
            const meta = document.createElement('div');
            meta.className = 'game-row-meta';
            const score = scoreById[s.playerId];
            meta.textContent = [s.gameCode, s.redZone ? '📺 RedZone' : null, FootballGame.kickoffStatus(byCode[s.gameCode] ? byCode[s.gameCode].kickoff_at : s.kickoffAt, over),
                byCode[s.gameCode] ? this.playerCountLabel(byCode[s.gameCode].playerCount) : null, `as ${s.playerName}`,
                s.isHost ? 'host' : null, score !== undefined ? this.ptsLabel(score) : null].filter(Boolean).join(' · ');
            info.append(title, meta);
            const open = document.createElement('button');
            open.type = 'button';
            open.className = 'btn ' + (over ? 'btn-secondary' : 'btn-primary') + ' game-row-btn';
            open.textContent = over ? 'Results' : current ? 'Continue' : 'Open';
            open.onclick = () => this.openGame(s);
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'game-row-remove';
            remove.setAttribute('aria-label', 'Remove from this phone');
            remove.textContent = '✕';
            remove.onclick = () => this.forgetGame(s);
            row.append(info, open, remove);
            list.appendChild(row);
        });
    }

    // "👥 3 players" for the games lists; nothing if the count isn't known.
    playerCountLabel(n) {
        if (!Number.isFinite(n)) return null;
        return n === 0 ? '👥 no players yet' : `👥 ${n} player${n === 1 ? '' : 's'}`;
    }

    renderLiveGames(games) {
        const panel = document.getElementById('live-games-panel');
        const list = document.getElementById('live-games-list');
        panel.style.display = games.length ? 'block' : 'none';
        list.innerHTML = '';
        // Live games first, then upcoming ones by kickoff.
        const kick = g => FootballGame.kickoffMs(g.kickoff_at) || 0;
        const upcoming = g => kick(g) > Date.now();
        [...games].sort((a, b) => upcoming(a) - upcoming(b) || (upcoming(a) ? kick(a) - kick(b) : 0)).slice(0, 20).forEach(g => {
            const row = document.createElement('div');
            row.className = 'game-row';
            const info = document.createElement('div');
            info.className = 'game-row-info';
            const title = document.createElement('div');
            title.className = 'game-row-title';
            title.textContent = this.cleanName(g.name) || `Game ${g.code}`;
            const meta = document.createElement('div');
            meta.className = 'game-row-meta';
            meta.textContent = [g.redzone ? '📺 RedZone' : null, FootballGame.kickoffStatus(g.kickoff_at), this.playerCountLabel(g.playerCount), `code ${g.code}`].filter(Boolean).join(' · ');
            info.append(title, meta);
            const join = document.createElement('button');
            join.type = 'button';
            join.className = 'btn btn-primary game-row-btn';
            join.textContent = 'Join';
            join.onclick = () => {
                const name = document.getElementById('join-name').value.trim() || localStorage.getItem('football_player_name');
                if (name) {
                    this.joinGame(g.code, name);
                } else {
                    this.prefillJoin(g.code);
                    this.showMessage('Enter your name, then tap Join Game.', 'info');
                }
            };
            row.append(info, join);
            list.appendChild(row);
        });
    }
    
    // 📺 RedZone games deal twice the common cards (not Punts: RedZone rarely shows them).
    static deckCount(cardType, redZone) {
        return redZone && cardType.rarity === 'common' && cardType.name !== 'Punt' ? cardType.count * 2 : cardType.count;
    }

    isRedZone() {
        return Boolean(this.mp.session && this.mp.session.redZone);
    }

    generateCards() {
        const deck = [];
        const redZone = this.isRedZone();
        FootballGame.CARD_TYPES.forEach(cardType => {
            for (let i = 0; i < FootballGame.deckCount(cardType, redZone); i++) {
                deck.push({
                    id: `${cardType.name.toLowerCase().replace(/[^a-z]/g, '_')}_${i}`,
                    name: cardType.name,
                    points: cardType.points,
                    type: cardType.type,
                    rarity: cardType.rarity,
                    category: cardType.category || 'general',
                    description: this.getCardDescription(cardType.name)
                });
            }
        });
        
        return this.shuffleDeck(deck);
    }
    
    getCardDescription(cardName) {
        const descriptions = {
            'Touchdown': 'Player scores in the end zone',
            'Field Goal': 'Any successful kick through uprights - field goals during play or extra points after touchdowns',
            'Interception': 'Defense catches offensive pass',
            'Sack': 'QB tackled behind line of scrimmage for a loss',
            'Safety': 'Offensive player tackled in own end zone or intentional grounding in end zone',
            'Penalty': 'The referee announces a penalty: accepted, declined or offsetting. A flag that gets picked up doesn\'t count',
            'First Down': 'Offensive team earns first down through yardage gained or penalty (excludes possession changes)',
            'Punt': 'Any punt, including pooch punts and punts that get muffed or blocked. Fake punts don\'t count',
            'Running Play': 'Ball carrier runs with it: handoffs, direct snaps, QB runs and scrambles. Kneel-downs count too',
            'Completed Pass': 'Pass attempt successfully caught by intended receiver',
            'Incomplete Pass': 'Pass attempt falls incomplete - not caught by intended receiver',
            'Timeout': 'Any timeout, injury timeouts included, or the two-minute warning (pros and college). TV commercial breaks don\'t count',
            'Third Down Conversion': 'A 3rd down that gains a first down or scores a touchdown',
            'Double Next': 'Play this card, then your next scoring card scores 2x points',
            'Draw Cards': 'Add 2 cards to your hand (up to 10 card limit)',
            'Any Score': 'Any touchdown, field goal or safety, by either team: offense, defense or a return (a blocked or missed kick run back for a TD counts). Pros and college. The extra point or 2-point try after a TD doesn\'t count on its own',
            'Loss of Yards': 'The ball ends up behind where the play started: a sack, a tackle for loss, a bad snap, a kneel-down, or a penalty on the offense (false start, holding, delay of game). Any down, 4th down included',
            'Turnover': 'The defense takes the ball: any interception or lost fumble. A fumble the offense keeps, a turnover on downs and a missed field goal don\'t count',
            'Fumble Recovery': 'Opposing team recovers a fumble, resulting in change of possession (includes muffed punts - excludes same team recovering own fumble)',
            'Pick Six': 'Interception returned for touchdown',
            'Hail Mary': 'TD pass of 40+ yards: it must be a touchdown. It doesn\'t have to be a true Hail Mary heave',
            'Blocked Kick': 'Defense blocks field goal attempt, extra point, or punt',
            'Two-Point Conversion': 'Team attempts a 2-point conversion, made or not (includes the 2-point plays in college overtime)',
            'Red Zone Stop': 'A drive reaches the 20-yard line or closer and ends with no points: a turnover, a stop on downs, a missed or blocked kick, or time runs out in the half or game',
            'End of Quarter': 'Any quarter ends: 1st, 2nd, 3rd or 4th (end of game or regulation), or an overtime period ends',
            'Replay Review': 'The referee announces that a play is under review: a coach\'s challenge or one the booth starts, pros and college. Counts whether or not the call changes. Quick checks with no announcement don\'t count',
            'Doinker': 'A kick hits an upright or the crossbar, on a field goal or an extra point. Counts whether or not it goes in',
            'Trade Deadline': 'Swap a random card from your hand with a random card from a random player\'s hand. Play it any time (once cards unlock). No undo',
            'Discard': 'Throw away one card you don\'t think will happen. Tap Discard, pick the card, confirm. It won\'t come back until your deck reshuffles'
        };
        return descriptions[cardName];
    }
    
    shuffleDeck(deck) {
        for (let i = deck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [deck[i], deck[j]] = [deck[j], deck[i]];
        }
        return deck;
    }
    
    dealHand() {
        this.hand = [];
        
        // Add starter discard card
        if (!this.hasStarterDiscardCard) {
            this.hand.push({
                id: 'starter_discard',
                name: 'Discard',
                points: 0,
                type: 'special',
                rarity: 'uncommon',
                category: 'special',
                description: this.getCardDescription('Discard')
            });
            this.hasStarterDiscardCard = true;
        }
        
        // Deal regular cards
        for (let i = 0; i < 7 && this.cards.length > 0; i++) {
            this.hand.push(this.cards.pop());
        }
        
        this.displayHand();
        this.updateDisplay();
    }
    
    setupEventListeners() {
        // Game codes are uppercase letters and digits: show and send them that way, whatever is typed.
        const codeInput = document.getElementById('join-code');
        codeInput.addEventListener('input', () => {
            const clean = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
            if (clean !== codeInput.value) codeInput.value = clean;
            document.getElementById('code-suggest').style.display = 'none';
        });
        this.setupNameField();
        document.getElementById('join-form').onsubmit = (e) => this.handleJoin(e);
        document.querySelectorAll('.mode-btn').forEach(btn => {
            btn.onclick = () => this.setJoinMode(btn.dataset.mode);
        });
        document.querySelectorAll('.rules-open-btn').forEach(btn => {
            btn.onclick = () => document.getElementById('rules-modal').classList.add('active');
        });
        document.getElementById('rules-close-btn').onclick = () =>
            document.getElementById('rules-modal').classList.remove('active');
        document.getElementById('rules-modal').onclick = (e) => {
            if (e.target.id === 'rules-modal') e.target.classList.remove('active');
        };
        document.getElementById('undo-bar-btn').onclick = () => {
            this.hideUndoBar();
            this.undoLastPlay();
        };
        // A tap anywhere but a card puts a lifted card back down.
        document.addEventListener('click', (e) => {
            if (this.liftedId && !e.target.closest('.card')) {
                this.liftedId = null;
                this.displayHand();
            }
        });
        // Phones sleep between plays: catch up on what happened when the screen comes back.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                this.catchUp();
                this.checkForUpdate();
            }
        });
        document.getElementById('update-btn').onclick = () => this.applyUpdate();
        setTimeout(() => this.checkForUpdate(), 5000);
        setInterval(() => this.checkForUpdate(), 5 * 60 * 1000);
        window.addEventListener('online', () => this.catchUp());
        document.getElementById('games-btn').onclick = () => {
            this.showScreen('welcome-screen');
            this.renderWelcome();
            window.scrollTo({ top: 0 });
        };
        document.getElementById('modal-results-btn').onclick = () => {
            document.getElementById('end-game-modal').classList.remove('active');
            this.updateEndGameButton();
            this.showScreen('game-screen');
            this.showTab('board');
        };
        document.getElementById('standings-line').onclick = () => this.showTab('board');
        document.getElementById('ticker').onclick = () => this.showTab('feed');
        document.querySelectorAll('#tab-bar .tab').forEach(tab => {
            tab.onclick = () => this.showTab(tab.dataset.tab);
        });
        // The chips in the scoreboard bar explain themselves when tapped.
        document.getElementById('milestone-chip').onclick = () => {
            const toGo = 10 - (this.cardsPlayed % 10);
            this.showMessage(`🎯 Milestone bonus: every 10th card you play adds +5. ` +
                (toGo === 1 ? 'Your next card gets it!' : `Play ${toGo} more cards to get the next one.`), 'info');
        };
        document.getElementById('combo-chip').onclick = () =>
            this.showMessage(`⚡ Double Next is on: your next scoring card counts ${this.comboMultiplier}×.`, 'info');
        document.getElementById('card-text-toggle').onclick = () => {
            this.cardTextMode = this.cardTextMode === 'short' ? 'full' : 'short';
            localStorage.setItem('football_card_text', this.cardTextMode);
            this.displayHand();
        };
        document.getElementById('end-game-btn').onclick = () => this.confirmEndGame();
        document.getElementById('confirm-yes-btn').onclick = () => this.closeConfirm(true);
        document.getElementById('confirm-no-btn').onclick = () => this.closeConfirm(false);
        document.getElementById('confirm-modal').onclick = (e) => {
            if (e.target.id === 'confirm-modal') this.closeConfirm(false);  // tap outside the box
        };
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.confirmResolve) this.closeConfirm(false);
            if (e.key === 'Escape') document.getElementById('rules-modal').classList.remove('active');
        });
        document.getElementById('undo-btn').onclick = () => this.undoLastPlay();
        document.getElementById('swap-btn').onclick = () => this.showSwapModal();
        setInterval(() => { this.tickSwaps(); this.tickLastCall(); this.tickKickoff(); this.updateEndGameButton(); }, 30000);
        document.getElementById('kickoff-start-btn').onclick = () => this.startNow();
        document.getElementById('kickoff-change-btn').onclick = () => this.openKickoffEdit();
        document.getElementById('kickoff-save-btn').onclick = () => this.saveKickoffEdit();
        document.getElementById('chat-form').onsubmit = (e) => {
            e.preventDefault();
            this.sendChat(document.getElementById('chat-input').value);
        };
        document.querySelectorAll('.feed-filter-btn').forEach(btn => {
            btn.onclick = () => this.setFeedFilter(btn.dataset.filter);
        });
        document.querySelectorAll('.quick-chat').forEach(btn => {
            btn.onclick = () => this.sendChat(btn.textContent);
        });
        document.getElementById('coach-tip-ok').onclick = () => {
            localStorage.setItem('football_tip_' + this.tipShown, '1');
            this.displayHand();
        };
        document.getElementById('modal-continue-btn').onclick = () => this.closeEndGameModal();
        document.querySelectorAll('.share-invite-btn').forEach(btn => {
            btn.onclick = () => this.showInviteModal();
        });
        document.getElementById('host-end-btn').onclick = () => this.showEndMenu();
        document.getElementById('top-undo-btn').onclick = () => this.undoLastPlay();
        document.getElementById('reopen-btn').onclick = () => this.reopenGame();
        document.getElementById('modal-reopen-btn').onclick = () => this.reopenGame();
    }

    // ---------- Updates: a phone left open keeps old code until it reloads ----------

    async checkForUpdate() {
        if (this.updateReady || document.hidden) return;
        const now = Date.now();
        if (this.lastUpdateCheck && now - this.lastUpdateCheck < 60000) return;
        this.lastUpdateCheck = now;
        try {
            const res = await fetch(`game.js?check=${now}`, { cache: 'no-store' });
            if (!res.ok) return;
            const m = (await res.text()).match(/static APP_VERSION = '([^']+)'/);
            if (!m || m[1] === FootballGame.APP_VERSION) return;
            this.updateReady = true;
            const welcome = document.getElementById('welcome-screen').classList.contains('active');
            const busy = document.querySelector('.modal-overlay.active') ||
                ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement && document.activeElement.tagName);
            if (welcome && !busy) {
                this.applyUpdate();
            } else {
                document.getElementById('update-banner').style.display = '';
                this.showUpdatePrompt(m[1]);
            }
        } catch {
            // offline: try again later
        }
    }

    // Pop-ups. makeModal opens an empty box; tapping outside it closes it, unless sticky.
    makeModal(id, boxClass = '', sticky = false) {
        document.getElementById(id)?.remove();
        const modal = el('div', 'modal-overlay active');
        modal.id = id;
        const box = el('div', `modal-content ${boxClass}`.trim());
        modal.appendChild(box);
        const close = () => modal.remove();
        if (!sticky) modal.onclick = (e) => { if (e.target === modal) close(); };
        document.body.appendChild(modal);
        return { box, close };
    }

    button(label, cls, onclick) {
        const btn = el('button', `btn ${cls}`, label);
        btn.type = 'button';
        btn.onclick = onclick;
        return btn;
    }

    buttonGroup(...buttons) {
        const group = el('div', 'button-group');
        group.append(...buttons);
        return group;
    }

    // A card in a Discard or Swap list: tap to pick it.
    pickRow(card, role) {
        const row = el('div', 'discard-card swap-pick');
        row.setAttribute('role', role);
        row.setAttribute('aria-checked', 'false');
        row.tabIndex = 0;
        const head = el('div', 'card-header');
        head.append(el('span', 'card-name', card.name), el('span', 'card-points', card.points ? this.ptsLabel(card.points) : 'Special'));
        row.appendChild(head);
        return row;
    }

    // A pop-up, once per new version, asking to reload. "Later" leaves the yellow bar up.
    showUpdatePrompt(version) {
        if (localStorage.getItem('fc_update_prompt') === version) return;
        localStorage.setItem('fc_update_prompt', version);
        const { box, close } = this.makeModal('update-prompt', 'confirm-content', true);
        box.append(
            el('div', 'modal-title confirm-title', '🆕 Football Cards was updated'),
            el('p', 'confirm-text', 'Reload the page to get the latest version. Your cards and score are saved, ' +
                'and you\'ll come straight back to this game.'),
            el('p', 'app-version', `Your version: ${FootballGame.APP_VERSION} · New version: ${version}`),
            this.buttonGroup(
                this.button('🔄 Reload now', 'btn-primary', () => { close(); this.applyUpdate(); }),
                this.button('Later', 'btn-secondary', close)));
    }

    // Saves, gets a fresh copy of the page, then reloads. The page names each file with
    // ?v=<version>, so the new page brings the new files with it.
    async applyUpdate() {
        const btn = document.getElementById('update-btn');
        btn.disabled = true;
        btn.textContent = 'Updating…';
        if (this.mp.session) await this.waitForSave();
        if (document.getElementById('game-screen').classList.contains('active')) sessionStorage.setItem('fc_back_to_game', '1');
        await fetch(window.location.pathname, { cache: 'reload' }).catch(() => null);
        window.location.reload();
    }

    // ---------- 🔀 Trade Deadline ----------

    tradeIsWithMe(ev) {
        const s = this.mp.session;
        return Boolean(s) && ev.player_id !== s.playerId && (ev.detail || '').toLowerCase() === s.playerName.toLowerCase();
    }

    // Waits until everything this phone has done is saved on the server.
    async waitForSave() {
        for (let i = 0; i < 50; i++) {
            if (!this.syncInFlight && !this.syncPending && !this.pendingEvents.length && !this.syncFailed) return true;
            if (!this.syncInFlight) this.syncToServer();
            await new Promise(r => setTimeout(r, 200));
        }
        return false;
    }

    async playTradeCard(card) {
        if (this.trading || !this.mp.session) return;
        const others = this.hand.filter(c => c.id !== card.id);
        if (!others.length) {
            this.showMessage('🔀 You need another card in your hand to trade.', 'info');
            return;
        }
        this.trading = true;
        const session = this.mp.session;
        try {
            if (!(await this.waitForSave())) throw new Error('Your hand is still saving. Try again in a moment.');
            if (this.mp.session !== session || this.finished) return;
            const give = others[Math.floor(Math.random() * others.length)];
            const result = await this.mp.tradeCard(this.compactCard(give));
            if (this.mp.session !== session) return;
            if (!result) {
                this.showMessage('🔀 No one else has cards to trade with yet. Keep it for later.', 'info');
                return;
            }
            const took = this.expandCard(result.took);
            const giveIndex = this.hand.findIndex(c => c.id === give.id);
            if (giveIndex >= 0) this.hand.splice(giveIndex, 1, took); else this.hand.push(took);
            const tradeIndex = this.hand.findIndex(c => c.id === card.id);
            if (tradeIndex >= 0) this.discardPile.push(...this.hand.splice(tradeIndex, 1));
            this.cardsPlayed++;
            this.idleSince = Date.now();
            this.playHistory = [];   // a trade can't be undone
            this.hideUndoBar();
            this.markTradedIn(took.id, result.partner);
            this.showTradeDialog('🔀 You played Trade Deadline!',
                `You swapped a random card with ${result.partner}.`, give, took);
            this.checkMilestoneBonus();
            this.autoDrawCards();
            this.displayHand();
            this.updateDisplay();
            this.persist();
        } catch (err) {
            this.showMessage(err.message, 'info');
        } finally {
            this.trading = false;
        }
    }

    // The name of whoever last played Trade Deadline on me.
    async whoTradedWithMe(ev) {
        const isMine = e => e.kind === 'trade' && this.tradeIsWithMe(e);
        let found = ev || [...this.feedEvents].reverse().find(isMine);
        if (!found) {
            try { found = (await this.mp.fetchEvents(40)).reverse().find(isMine); } catch { /* offline */ }
        }
        return found ? found.player_name : 'Another player';
    }

    escapeHtml(text) {
        return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    }

    // Cards that just arrived by trade get a "🔀 New from …" tag until they're played.
    markTradedIn(id, from) {
        this.tradedIn.set(id, from);
    }

    // The big "what just happened" box for a trade: lost card → new card. Needs a tap.
    showTradeDialog(title, text, lost, got) {
        const { box, close } = this.makeModal('trade-dialog', 'trade-dialog', true);
        const side = (label, card, cls) => {
            const d = el('div', `trade-side ${cls}`);
            d.append(el('div', 'trade-label', label), el('div', 'trade-card-name', card ? card.name : '?'),
                el('div', 'trade-card-pts', card ? (card.points ? this.ptsLabel(card.points) : 'Special') : ''));
            return d;
        };
        const swap = el('div', 'trade-swap');
        swap.append(side('You lost', lost, 'lost'), el('div', 'trade-arrow', '➜'), side('You got', got, 'got'));
        box.append(el('div', 'modal-title', title), el('p', 'confirm-text', text), swap,
            this.button('Got it', 'btn-primary', close));
    }

    // Someone traded with me: fetch my hand as the server has it now.
    async pickUpTrade(quiet = false, ev = null) {
        if (this.pickingUpTrade || !this.mp.session) return;
        this.pickingUpTrade = true;
        const session = this.mp.session;
        try {
            await this.waitForSave();
            const row = await this.mp.resume();
            if (!row || !this.mp.session || this.mp.session.playerId !== session.playerId || !row.state) return;
            if ((Number(row.state.tradeSeq) || 0) <= this.tradeSeq) return;
            const before = new Map(this.hand.map(c => [c.id, c]));
            this.restoreState(row.state);
            const after = new Set(this.hand.map(c => c.id));
            const lost = [...before.values()].filter(c => !after.has(c.id));
            const got = this.hand.filter(c => !before.has(c.id));
            this.liftedId = null;
            this.hideUndoBar();
            this.writeLocalSave(row.player_id, this.serializeState());
            this.displayHand();
            this.updateDisplay();
            if (!lost.length && !got.length) {
                if (!quiet) this.showMessage('🔀 Someone traded cards with you.', 'special');
                return;
            }
            const who = await this.whoTradedWithMe(ev);
            got.forEach(c => this.markTradedIn(c.id, who));
            this.displayHand();
            this.showTradeDialog(`🔀 ${who} played Trade Deadline on you!`,
                'They swapped a random card from your hand for one of theirs.', lost[0], got[0]);
            if (navigator.vibrate) navigator.vibrate([60, 60, 60]);
        } catch (err) {
            console.error(err);
        } finally {
            this.pickingUpTrade = false;
        }
    }

    // ---------- 📣 Last Call and 🏁 End, from the top bar (anyone can) ----------

    static LAST_CALL = '📣 Last call! Play your last cards now: hands stop refilling. The game ends in about 2 minutes.';
    static PLAY_ON_MS = 10 * 60 * 1000;

    static isLastCall(ev) {
        return ev.kind === 'chat' && (ev.detail || '').startsWith('📣 Last call!');
    }

    noteLastCall(ev) {
        if (FootballGame.isLastCall(ev)) this.lastCallAt = Math.max(this.lastCallAt, Date.parse(ev.created_at) || 0);
    }

    // After a Last Call hands don't refill, so playing your last cards can't leave you holding 7 new ones.
    refillsStopped() {
        return this.lastCallAt > this.playOnFrom;
    }

    // The game went on after all: 10 minutes after a Last Call, a player down to 2 cards can ask for more.
    canPlayOn() {
        return !this.finished && this.refillsStopped() && this.hand.length <= 2 &&
            Date.now() - this.lastCallAt >= FootballGame.PLAY_ON_MS;
    }

    playOn() {
        if (!this.canPlayOn()) return;
        this.playOnFrom = this.lastCallAt;
        this.playHistory = [];   // an undo can't reach back past the new cards
        this.hideUndoBar();
        this.autoDrawCards();
        this.displayHand();
        this.updateDisplay();
        this.persist();
    }

    // Shows the Draw button once the 10 minutes are up.
    tickLastCall() {
        if (this.canPlayOn() && !document.getElementById('play-on-btn')) this.displayHand();
    }

    showEndMenu() {
        if (this.finished || !this.mp.session) return;
        const { box, close } = this.makeModal('host-menu', 'confirm-content');
        const call = this.button('📣 Send Last Call', 'btn-primary', async () => {
            call.disabled = true;
            if (await this.sendChat(FootballGame.LAST_CALL)) {
                close();
                this.displayHand();
                this.showMessage('📣 Last call sent to everyone. Hands stop refilling.', 'success');
            } else {
                call.disabled = false;
            }
        });
        box.append(
            el('div', 'modal-title confirm-title', `Wrap up ${this.gameLabel(this.mp.session) || `game ${this.mp.session.gameCode}`}`),
            el('p', 'confirm-text', 'Send a last call so everyone can play their final cards, then end the game. Hands stop refilling after a last call. ' +
                'Ending posts every final score in the chat.'),
            this.buttonGroup(call,
                this.button('🏁 End Game for Everyone', 'btn-danger', () => { close(); this.confirmEndGame(); }),
                this.button('Keep Playing', 'btn-secondary', close)));
    }

    // ---------- Invite: QR code to scan, or send the link ----------

    static QR_LIB = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js';

    loadQrLib() {
        if (window.qrcode) return Promise.resolve(window.qrcode);
        if (!this.qrLibPromise) {
            this.qrLibPromise = new Promise((resolve, reject) => {
                const tag = document.createElement('script');
                tag.src = FootballGame.QR_LIB;
                tag.onload = () => window.qrcode ? resolve(window.qrcode) : reject(new Error('QR code library missing'));
                tag.onerror = () => { this.qrLibPromise = null; reject(new Error('QR code library failed to load')); };
                document.head.appendChild(tag);
            });
        }
        return this.qrLibPromise;
    }

    showInviteModal() {
        const session = this.mp.session;
        if (!session) return;
        const url = this.inviteUrl(session.gameCode);
        const { box, close } = this.makeModal('invite-modal', 'invite-content');
        const qr = el('div', 'invite-qr', 'Loading QR code…');
        qr.setAttribute('role', 'img');
        qr.setAttribute('aria-label', `QR code for the invite link to game ${session.gameCode}`);
        const hint = el('p', 'invite-hint', 'In the same room? Have them point their phone camera at this code.');
        box.append(
            el('div', 'modal-title', 'Invite Friends'),
            el('p', 'invite-game', [this.gameLabel(session), `code ${session.gameCode}`].filter(Boolean).join(' · ')),
            qr, hint, el('p', 'invite-link', url),
            this.buttonGroup(
                this.button('📨 Send Invite Link', 'btn-primary', () => this.shareInvite()),
                this.button('Close', 'btn-secondary', close)));
        this.loadQrLib().then(make => {
            const code = make(0, 'M');
            code.addData(url);
            code.make();
            qr.innerHTML = code.createSvgTag({ cellSize: 6, margin: 3, scalable: true });
        }).catch(() => {
            qr.remove();
            hint.textContent = 'Send them the link below.';
        });
    }

    continueGame() {
        this.displayHand();
        this.updateDisplay();
        this.showScreen('game-screen');
    }
    
    playCard(cardIndex) {
        if (this.finished) return;
        if (this.beforeKickoff()) {
            this.showMessage(`🕐 Cards unlock at kickoff, ${FootballGame.countdown(this.kickoffAt)}.`, 'info');
            return;
        }
        if (cardIndex < 0 || cardIndex >= this.hand.length) return;
        
        const card = this.hand[cardIndex];
        
        // Handle discard card
        if (card.type === 'special' && card.name === 'Discard') {
            this.showDiscardModal(cardIndex);
            return;
        }
        if (card.name === 'Trade Deadline') {
            this.playTradeCard(card);
            return;
        }
        
        const handBefore = new Set(this.hand.map(c => c.id));
        const scoreBefore = this.score;
        this.idleSince = Date.now();
        this.saveToHistory(card, cardIndex);
        this.hand.splice(cardIndex, 1);
        this.cardsPlayed++;
        this.discardPile.push(card);
        
        this.lastPlayDetail = '';
        this.capturePlayMsg = true;
        this.playMsg = null;
        try {
            this.processCard(card);
        } finally {
            this.capturePlayMsg = false;
        }
        this.queueEvent('play', card.name, this.score - scoreBefore, this.lastPlayDetail);
        this.showUndoBar(this.playMsg || `${card.name} ${this.formatPoints(this.score - scoreBefore)}`.trim());
        this.autoDrawCards();
        // Remember what this play drew, so Undo can put those cards back.
        this.playHistory[this.playHistory.length - 1].drawn =
            this.hand.filter(c => !handBefore.has(c.id)).map(c => c.id);
        this.checkMilestoneBonus();
        this.displayHand();
        this.updateDisplay();
        this.persist();
    }
    
    // What playing this card right now would do, without doing it. playCard uses the
    // same numbers, so the preview on a lifted card always matches the real score.
    previewPlay(card) {
        const r = { points: 0, multiplier: 1, bonus: 0, notes: [] };
        if (card.type === 'event' || card.type === 'defensive') {
            r.multiplier = this.comboMultiplier;   // Double Next
            r.points = Math.round(card.points * r.multiplier);
            if (r.multiplier > 1) r.notes.push(`${r.multiplier}× Double Next`);
        }
        if ((this.cardsPlayed + 1) % 10 === 0) {
            r.bonus += 5;
            r.notes.push('+5 milestone');
        }
        return r;
    }

    processCard(card) {
        const preview = this.previewPlay(card);

        // Process card by type
        switch (card.type) {
            case 'event':
            case 'defensive':
                this.handleScoringCard(card, preview);
                break;
            case 'action':
                this.handleActionCard(card, preview);
                break;
        }
    }
    
    handleScoringCard(card, preview) {
        const { points, multiplier } = preview;
        this.score += points;
        
        let message = `${card.name} for ${points} point${Math.abs(points) === 1 ? '' : 's'}!`;
        if (multiplier > 1) {
            message += ` (${multiplier}× Double Next!)`;
            this.lastPlayDetail = `${multiplier}×`;
        }
        if (card.rarity === 'legendary') {
            message = `🌟 LEGENDARY! ${message}`;
        }
        
        this.showMessage(message, card.rarity === 'legendary' ? 'special' : 'success');
        this.comboMultiplier = 1;
    }
    
    handleActionCard(card, preview) {
        switch (card.name) {
            case 'Double Next':
                this.comboMultiplier = 2;
                this.showMessage('Next scoring card worth DOUBLE points!', 'success');
                break;
            case 'Draw Cards':
                this.drawExtraCards(2);
                this.showMessage('Drew 2 extra cards!', 'success');
                break;
        }
    }
    
    autoDrawCards() {
        if (this.refillsStopped()) return;
        if (this.hand.length <= 2 && this.cards.length > 0) {
            this.drawToHandSize(7);
        } else if (this.hand.length <= 2 && this.cards.length === 0 && this.discardPile.length > 0) {
            this.reshuffleDiscardPile();
            this.drawToHandSize(7);
        }
    }
    
    reshuffleDiscardPile() {
        if (this.discardPile.length === 0) return;
        
        this.cards = [...this.discardPile];
        this.discardPile = [];
        this.cards = this.shuffleDeck(this.cards);
        
        this.showMessage('♻️ Deck empty! Reshuffling played cards...', 'info');
    }
    
    drawExtraCards(count) {
        for (let i = 0; i < count && this.cards.length > 0 && this.hand.length < 10; i++) {
            this.hand.push(this.cards.pop());
        }
    }
    
    drawToHandSize(targetSize) {
        if (this.cards.length === 0 && this.discardPile.length > 0) {
            this.reshuffleDiscardPile();
        }
        
        const cardsToDraw = Math.min(targetSize - this.hand.length, this.cards.length);
        for (let i = 0; i < cardsToDraw; i++) {
            this.hand.push(this.cards.pop());
        }
        
        if (cardsToDraw > 0) {
            this.showMessage(`Drew ${cardsToDraw} cards!`, 'info');
        }
    }
    
    // Discard: pick one card, then confirm. The picked card goes back into the deck.
    showDiscardModal(discardCardIndex) {
        const discardCard = this.hand[discardCardIndex];
        const others = this.hand.filter((card, index) => index !== discardCardIndex);
        if (!discardCard || others.length === 0) {
            this.showMessage('No other cards to discard!', 'info');
            return;
        }
        let chosen = null;
        const { box, close } = this.makeModal('discard-modal');
        const grid = el('div', 'discard-cards-grid');
        grid.setAttribute('role', 'radiogroup');
        const go = this.button('', 'btn-danger', () => {
            if (!chosen) return;
            const target = this.hand.findIndex(c => c.id === chosen.id);
            const discardIndex = this.hand.findIndex(c => c.id === discardCard.id);
            close();
            if (target >= 0 && discardIndex >= 0) this.discardCard(target, discardIndex);
        });
        const refresh = () => {
            go.disabled = !chosen;
            go.textContent = chosen ? `Discard ${chosen.name}` : 'Pick a card';
        };
        others.forEach(card => {
            const row = this.pickRow(card, 'radio');
            row.onclick = () => {
                chosen = chosen && chosen.id === card.id ? null : card;
                grid.querySelectorAll('.swap-pick').forEach(r => {
                    const on = r === row && Boolean(chosen);
                    r.classList.toggle('picked', on);
                    r.setAttribute('aria-checked', String(on));
                });
                refresh();
            };
            grid.appendChild(row);
        });
        refresh();
        box.append(el('h3', '', '🗑️ Discard a Card'),
            el('p', 'swap-sub', 'Pick the card you don\'t think will happen. It goes on your played pile (it won\'t come back unless your deck reshuffles), and this Discard card is used up.'),
            grid, this.buttonGroup(go, this.button('Cancel', 'btn-secondary', close)));
    }

    discardCard(cardToDiscardIndex, discardCardIndex) {
        if (cardToDiscardIndex < 0 || cardToDiscardIndex >= this.hand.length) return;
        
        const cardToDiscard = this.hand[cardToDiscardIndex];
        
        // Remove both cards from hand
        if (cardToDiscardIndex > discardCardIndex) {
            this.hand.splice(cardToDiscardIndex, 1);
            this.hand.splice(discardCardIndex, 1);
        } else {
            this.hand.splice(discardCardIndex, 1);
            this.hand.splice(cardToDiscardIndex, 1);
        }
        
        // The discarded card goes on the played pile: it comes back only if the deck runs out and reshuffles.
        this.discardPile.push(cardToDiscard);
        
        this.idleSince = Date.now();
        // Undo can't reach back past a Discard: the hand it would restore no longer exists.
        this.playHistory = [];
        this.hideUndoBar();
        this.showMessage(`🗑️ Discarded ${cardToDiscard.name}. It won't come back unless your deck reshuffles.`, 'info');
        this.queueEvent('discard', cardToDiscard.name, 0);
        this.autoDrawCards();   // refill if the discard left 2 or fewer cards
        this.displayHand();
        this.updateDisplay();
        this.persist();
    }
    
    // ---------- 🔄 Swaps: a way out of a hand that won't play ----------
    // 2 per game: one from the start, the second after 15 minutes without playing a card.
    // A Swap sends any cards you pick back into the deck and deals you that many new ones.

    static START_SWAPS = 1;
    static SWAPS_PER_GAME = 2;
    static SWAP_EARN_MS = 15 * 60 * 1000;
    static SWAP_RULE = 'You get 2 Swaps per game. The 1st is ready from the start. The 2nd unlocks once you go ' +
        '15 minutes without playing a card. The clock starts at your first card, and each card you play restarts it.';

    // The clock for the 2nd Swap starts at the player's first card, so joining early doesn't count.
    swapClockRunning() {
        return Number.isFinite(this.idleSince);
    }

    canEarnSwap() {
        return this.swaps + this.swapsUsed < FootballGame.SWAPS_PER_GAME;
    }

    // Runs every 30 seconds and when the screen wakes up.
    tickSwaps() {
        if (!this.mp.session || this.finished) return;
        if (this.canEarnSwap() && this.swapClockRunning() && Date.now() - this.idleSince >= FootballGame.SWAP_EARN_MS) {
            this.swaps++;
            this.idleSince = Date.now();
            this.showMessage(`🔄 15 minutes without a play: your 2nd Swap is unlocked! You now have ${this.swaps}.`, 'special');
            this.persist();
        }
        this.updateSwapButton();
    }

    updateSwapButton() {
        const btn = document.getElementById('swap-btn');
        const note = document.getElementById('swap-note');
        if (!btn) return;
        const show = Boolean(this.mp.session) && !this.finished;
        btn.style.display = show ? '' : 'none';
        note.style.display = show ? '' : 'none';
        if (!show) return;
        btn.disabled = this.swaps < 1 || this.hand.length === 0 || this.beforeKickoff();
        btn.textContent = `🔄 Swap${this.swaps ? ` (${this.swaps})` : ''}`;
        let text;
        if (!this.canEarnSwap()) {
            text = this.swaps === 0 ? 'You\'ve used both Swaps for this game.'
                : this.swaps === 1 ? '1 Swap ready, your last one this game.'
                : '2 Swaps ready: that\'s all you get this game.';
        } else if (!this.swapClockRunning()) {
            text = (this.swaps ? '1 Swap ready. ' : 'No Swaps right now. ') +
                'Your 2nd unlocks after 15 min without playing a card. The clock starts when you play your first card.';
        } else {
            const mins = Math.max(1, Math.ceil((FootballGame.SWAP_EARN_MS - (Date.now() - this.idleSince)) / 60000));
            text = (this.swaps ? '1 Swap ready. ' : 'No Swaps right now. ') +
                `Your 2nd unlocks after 15 min without playing a card: ${mins} min to go.`;
        }
        note.innerHTML = '';
        const how = document.createElement('button');
        how.type = 'button';
        how.className = 'link-btn';
        how.textContent = 'How Swaps work';
        how.onclick = () => this.showMessage('🔄 ' + FootballGame.SWAP_RULE, 'info');
        note.append(text + ' ', how);
    }

    showSwapModal() {
        if (this.finished || this.swaps < 1 || !this.hand.length || this.beforeKickoff()) return;
        const chosen = new Set();
        const { box, close } = this.makeModal('swap-modal');
        const grid = el('div', 'discard-cards-grid');
        const go = this.button('', 'btn-primary', () => {
            close();
            this.swapCards([...chosen]);
        });
        const refresh = () => {
            go.disabled = chosen.size === 0;
            go.textContent = chosen.size ? `Swap ${chosen.size} card${chosen.size === 1 ? '' : 's'}` : 'Pick cards to swap';
        };
        const pick = (row, card, on) => {
            if (on) chosen.add(card.id); else chosen.delete(card.id);
            row.classList.toggle('picked', on);
            row.setAttribute('aria-checked', String(on));
        };
        const rows = this.hand.map(card => {
            const row = this.pickRow(card, 'checkbox');
            row.onclick = () => { pick(row, card, !chosen.has(card.id)); refresh(); };
            grid.appendChild(row);
            return [row, card];
        });
        const all = this.button('Pick whole hand', 'btn-secondary', () => {
            rows.forEach(([row, card]) => pick(row, card, true));
            refresh();
        });
        refresh();
        box.append(el('h3', '', '🔄 Swap Cards'),
            el('p', 'swap-sub', 'Pick the cards you want to trade in. They go back into the deck and you get the same number of new cards. ' +
                (this.swaps === 1 ? 'Uses your only Swap.' : `Uses 1 of your ${this.swaps} Swaps.`)),
            grid, this.buttonGroup(go, all, this.button('Cancel', 'btn-secondary', close)));
    }

    swapCards(ids) {
        if (this.finished || this.swaps < 1) return;
        const out = this.hand.filter(c => ids.includes(c.id));
        if (!out.length) return;
        // Deal the new cards before the old ones go back, so you can't get the same card straight back.
        if (this.cards.length < out.length && this.discardPile.length) {
            this.cards = this.shuffleDeck([...this.cards, ...this.discardPile]);
            this.discardPile = [];
        }
        const fresh = [];
        while (fresh.length < out.length && this.cards.length) fresh.push(this.cards.pop());
        this.hand = this.hand.filter(c => !ids.includes(c.id)).concat(fresh);
        this.cards = this.shuffleDeck(this.cards.concat(out));

        this.swaps--;
        this.swapsUsed++;
        if (this.swapClockRunning()) this.idleSince = Date.now();   // a Swap doesn't start the clock
        this.playHistory = [];   // an undo can't reach back past a swap
        this.liftedId = null;
        this.hideUndoBar();
        const n = out.length;
        this.showMessage(`🔄 Swapped ${n} card${n === 1 ? '' : 's'}. ` +
            `New: ${fresh.map(c => c.name).join(', ') || 'none (deck is empty)'}. ` +
            (this.swaps ? `You have ${this.swaps} Swap left.`
                : this.canEarnSwap() ? 'Your 2nd Swap unlocks after 15 min without playing a card.'
                : 'That was your last Swap this game.'), 'success');
        this.queueEvent('swap', null, 0, `${n} card${n === 1 ? '' : 's'}`);
        this.displayHand();
        this.updateDisplay();
        this.persist();
    }

    checkMilestoneBonus() {
        if (this.cardsPlayed > 0 && this.cardsPlayed % 10 === 0) {
            const bonus = 5;
            this.score += bonus;
            this.showMessage(`🎯 ${this.cardsPlayed} Cards Milestone! +${bonus} bonus points!`, 'success');
            this.queueEvent('milestone', null, bonus, `${this.cardsPlayed} cards played`);
        }

    }
    
    undoLastPlay() {
        if (this.finished) return;
        if (this.playHistory.length === 0) {
            this.showMessage('No moves to undo', 'info');
            return;
        }
        
        const lastPlay = this.playHistory.pop();
        const scoreBeforeUndo = this.score;
        this.score = lastPlay.scoreBefore;
        this.cardsPlayed = lastPlay.cardsPlayedBefore;
        if (lastPlay.comboMultiplierBefore !== undefined) {
            this.comboMultiplier = lastPlay.comboMultiplierBefore;   // undoing Double Next removes its 2x
        }

        // Take the played card back out of the discard pile (or the deck, if it was reshuffled)
        for (const pile of [this.discardPile, this.cards]) {
            const i = pile.findIndex(card => card.id === lastPlay.card.id);
            if (i !== -1) {
                pile.splice(i, 1);
                break;
            }
        }

        if (lastPlay.drawn) {
            // Put back the cards this play drew (Draw Cards or a refill), on top of the deck in order.
            const drawn = lastPlay.drawn
                .map(id => this.hand.find(c => c.id === id))
                .filter(Boolean);
            this.hand = this.hand.filter(c => !lastPlay.drawn.includes(c.id));
            for (let i = drawn.length - 1; i >= 0; i--) this.cards.push(drawn[i]);
            this.hand.splice(Math.min(lastPlay.cardIndex, this.hand.length), 0, lastPlay.card);
        } else {
            // Saved before this fix: old behaviour.
            this.hand.splice(lastPlay.cardIndex, 0, lastPlay.card);
            while (this.hand.length > 7) {
                this.cards.push(this.hand.pop());
            }
        }
        this.queueEvent('undo', lastPlay.card.name, this.score - scoreBeforeUndo);
        
        this.displayHand();
        this.updateDisplay();
        this.hideUndoBar();
        this.liftedId = null;
        this.showMessage(`↶ Undid ${lastPlay.card.name}`, 'info');
        this.persist();
    }
    
    saveToHistory(card, cardIndex) {
        this.playHistory.push({
            card: card,
            cardIndex: cardIndex,
            scoreBefore: this.score,
            cardsPlayedBefore: this.cardsPlayed,
            comboMultiplierBefore: this.comboMultiplier
        });
        
        if (this.playHistory.length > 5) {
            this.playHistory.shift();
        }
    }
    
    displayHand() {
        const container = document.getElementById('player-hand');
        const statusEl = document.getElementById('hand-status');
        
        container.innerHTML = '';
        container.classList.remove('at-limit');
        // A traded-in card loses its "New from" tag once it leaves the hand.
        const inHand = new Set(this.hand.map(c => c.id));
        [...this.tradedIn.keys()].forEach(id => { if (!inHand.has(id)) this.tradedIn.delete(id); });
        document.getElementById('hand-count').textContent = this.hand.length ? `(${this.hand.length})` : '';
        container.classList.toggle('short-text', this.cardTextMode === 'short');
        const toggle = document.getElementById('card-text-toggle');
        toggle.textContent = this.cardTextMode === 'short' ? 'Text: Short' : 'Text: Full';
        toggle.setAttribute('aria-label', this.cardTextMode === 'short' ? 'Show full card text' : 'Show short card text');
        statusEl.style.display = 'none';
        
        // Show hand notifications
        this.updateHandStatus(statusEl, container);
        this.updateCoachTip();
        
        // Sort cards by point value
        const sortedHand = [...this.hand].map((card, originalIndex) => ({
            card, originalIndex
        })).sort((a, b) => {
            if (a.card.points === 0 && b.card.points === 0) {
                return a.card.name.localeCompare(b.card.name);
            }
            if (a.card.points === 0) return 1;
            if (b.card.points === 0) return -1;
            return a.card.points - b.card.points;
        });
        
        // Display sorted cards
        sortedHand.forEach(({card, originalIndex}) => {
            const cardDiv = this.createCardElement(card, originalIndex);
            container.appendChild(cardDiv);
        });
    }
    
    // One-time tips, the first time you hold a card that needs explaining.
    static TIPS = {
        basics: '🏈 <b>Play a card only after it really happens</b> on the field, never before. ' +
                '<b>One card per real play:</b> two touchdowns for two Touchdown cards. Wrong card? Tap UNDO.',
        redzone: '📺 <b>RedZone game:</b> anything you see live, on a replay or a Rewind, or hear the announcer say ' +
                 'happened, counts. Your deck has twice the common cards, so it lasts all afternoon.',
        double: '⚡ <b>Double Next:</b> your next scoring card counts 2×. Play it just before a big one, like a Touchdown.',
        trade: '🔀 <b>Trade Deadline:</b> play it to swap a random card of yours for a random card from a random ' +
               'player\'s hand. A gamble: you might get a Touchdown, or their Safety. It can\'t be undone.',
        swap: '🔄 <b>Swap:</b> stuck with cards that won\'t come up? Tap Swap to trade any of them for new cards. ' +
              FootballGame.SWAP_RULE
    };

    updateCoachTip() {
        const box = document.getElementById('coach-tip');
        const has = name => this.hand.some(c => c.name === name);
        const want = this.finished ? null : [
            ['basics', this.hand.length > 0 && !this.beforeKickoff()],
            ['redzone', this.isRedZone()],
            ['double', has('Double Next')],
            ['trade', has('Trade Deadline')],
            ['swap', Boolean(this.mp.session) && this.swaps > 0 && this.swapClockRunning() && Date.now() - this.idleSince > 10 * 60 * 1000]
        ].find(([key, show]) => show && !localStorage.getItem('football_tip_' + key));
        this.tipShown = want ? want[0] : null;
        box.style.display = want ? '' : 'none';
        if (want) document.getElementById('coach-tip-text').innerHTML = FootballGame.TIPS[want[0]];
    }

    updateHandStatus(statusEl, container) {
        const hasCards = this.cards.length > 0 || this.discardPile.length > 0;

        if (this.refillsStopped()) {
            if (this.finished) return;
            statusEl.textContent = '📣 Last Call: your hand won\'t refill, so play what you can.';
            statusEl.className = 'hand-notification hand-low';
            statusEl.style.display = 'block';
            if (this.canPlayOn() && hasCards) {
                const btn = this.button('Game still going? Draw back to 7', 'btn-primary', () => this.playOn());
                btn.id = 'play-on-btn';
                statusEl.append(btn);
            }
            return;
        }
        
        if (this.hand.length >= 10 && hasCards) {
            const drawCount = Math.min(7 - (this.hand.length - 1), this.cards.length);
            statusEl.textContent = `⚠️ Hand Full! Playing a card will draw ${drawCount} more`;
            statusEl.className = 'hand-notification hand-full';
            statusEl.style.display = 'block';
            container.classList.add('at-limit');
        } else if (this.hand.length <= 4 && this.hand.length >= 3 && hasCards) {
            const cardsToPlay = this.hand.length - 2;
            statusEl.textContent = cardsToPlay === 1 ? 
                `📋 Low Hand - Play one more card and you will automatically draw back to 7` :
                `📋 Low Hand - Play ${cardsToPlay} more cards and you will automatically draw back to 7`;
            statusEl.className = 'hand-notification hand-low';
            statusEl.style.display = 'block';
        }
    }
    
    createCardElement(card, originalIndex) {
        const cardDiv = document.createElement('div');
        cardDiv.className = `card ${card.type}`;
        
        if (card.type === 'special' && card.name === 'Discard') {
            cardDiv.classList.add('discard-card-style');
        }
        if (card.name === 'Trade Deadline') cardDiv.classList.add('trade-card');
        
        // First tap lifts the card; a second tap plays it. Stops stray taps from playing.
        const lifted = card.id === this.liftedId;
        if (lifted) cardDiv.classList.add('lifted');
        if (this.beforeKickoff()) cardDiv.classList.add('locked');
        cardDiv.onclick = () => {
            if (this.finished) return;
            if (this.beforeKickoff()) {
                this.showMessage(`🕐 Cards unlock at kickoff, ${FootballGame.countdown(this.kickoffAt)}.`, 'info');
                return;
            }
            if (this.liftedId === card.id) {
                this.liftedId = null;
                this.playCard(originalIndex);
            } else {
                this.liftedId = card.id;
                this.displayHand();
            }
        };
        
        const pointsDisplay = card.points === 0 ? 'Special' : this.ptsLabel(card.points);
        const rarityIcon = this.getRarityIcon(card.rarity);

        // Small tags: multipliers on this card right now, and special cards.
        const tags = [];
        const live = !this.finished && card.name !== 'Discard';
        const preview = live ? this.previewPlay(card) : null;
        if (preview && this.comboMultiplier > 1 && (card.type === 'event' || card.type === 'defensive')) {
            tags.push(`<span class="card-tag tag-combo">⚡ ${this.comboMultiplier}×</span>`);
        }
        if (card.name === 'Trade Deadline') tags.push('<span class="card-tag tag-trade">🔀 Special · random swap</span>');
        const tradedFrom = this.tradedIn.get(card.id);
        if (tradedFrom) {
            cardDiv.classList.add('traded-in');
            tags.push(`<span class="card-tag tag-trade">🔀 New from ${this.escapeHtml(tradedFrom)}</span>`);
        }
        if (FootballGame.isJackpot(card)) tags.push('<span class="card-tag tag-free">🎟 Jackpot · free to hold at the end</span>');

        let hint = '';
        if (lifted) {
            if (card.name === 'Discard') {
                hint = 'Tap again to pick a card to discard ▶';
            } else if (card.name === 'Trade Deadline') {
                hint = 'Tap again to trade a random card ▶<div class="hint-notes">With a random player · can\'t be undone</div>';
            } else {
                const total = preview.points + preview.bonus;
                const pts = total ? ` <b>+${total}</b>` : '';
                const notes = preview.notes;
                hint = `Tap again to play${pts} ▶` + (notes.length ? `<div class="hint-notes">${notes.join(' · ')}</div>` : '');
            }
        }
        
        cardDiv.innerHTML = `
            <div class="card-header">
                <span class="card-name">${rarityIcon ? `<span class="card-rarity">${rarityIcon}</span>` : ''}${card.name}</span>
                <span class="card-points">${pointsDisplay}</span>
            </div>
            ${tags.length ? `<div class="card-tags">${tags.join('')}</div>` : ''}
            <div class="card-description">${card.description}</div>
            ${hint ? `<div class="card-play-hint">${hint}</div>` : ''}
        `;
        
        return cardDiv;
    }
    
    getRarityIcon(rarity) {
        const icons = {
            'uncommon': '💎',
            'rare': '⭐',
            'legendary': '🏆'
        };
        return icons[rarity] || '';
    }
    
    updateDisplay() {
        document.getElementById('current-score').textContent = this.score;
        document.getElementById('score-unit').textContent = Math.abs(this.score) === 1 ? 'pt' : 'pts';
        document.getElementById('cards-played').textContent = this.cardsPlayed;
        document.getElementById('cards-remaining').textContent = this.cards.length;
        const toGo = 10 - (this.cardsPlayed % 10);
        document.getElementById('next-milestone').textContent = `+5 in ${toGo} cards`;
        this.updateSwapButton();
        this.updateTopUndo();
        this.updateComboDisplay();
        this.checkMilestoneApproach();
    }
    
    checkMilestoneApproach() {
        const nextMilestone = Math.ceil((this.cardsPlayed + 1) / 10) * 10;
        const cardsUntilMilestone = nextMilestone - this.cardsPlayed;
        const chip = document.getElementById('milestone-chip');
        const hot = cardsUntilMilestone === 1;
        chip.classList.toggle('hot', hot);
        if (hot) document.getElementById('next-milestone').textContent = 'next card +5!';
    }
    
    updateComboDisplay() {
        const combo = document.getElementById('combo-chip');
        combo.style.display = this.comboMultiplier > 1 ? '' : 'none';
        combo.textContent = `⚡ ${this.comboMultiplier}× next card`;
    }
    
    // ---------- Ending a game ----------

    // Shows the "are you sure?" box; resolves true if they confirm.
    // danger: the big red "ARE YOU SURE?" look, for ending a game.
    askConfirm(title, text, yesLabel, danger = false, subject = '') {
        document.querySelector('#confirm-modal .confirm-content').classList.toggle('confirm-danger', danger);
        document.getElementById('confirm-title').textContent = title;
        const subjectEl = document.getElementById('confirm-subject');
        subjectEl.textContent = subject;
        subjectEl.style.display = subject ? '' : 'none';
        document.getElementById('confirm-text').textContent = text;
        document.getElementById('confirm-yes-btn').textContent = yesLabel;
        document.getElementById('confirm-modal').classList.add('active');
        document.getElementById('confirm-no-btn').focus();
        return new Promise(resolve => { this.confirmResolve = resolve; });
    }

    closeConfirm(answer) {
        document.getElementById('confirm-modal').classList.remove('active');
        const resolve = this.confirmResolve;
        this.confirmResolve = null;
        if (resolve) resolve(answer);
    }

    async confirmEndGame() {
        if (this.finished) return;
        const session = this.mp.session;
        if (!session) return;
        const name = this.gameLabel(session) || `Game ${session.gameCode}`;
        const yes = await this.askConfirm('⚠️ ARE YOU SURE?',
            `This ends ${name} (code ${session.gameCode}) for EVERYONE, right now. Every final score is locked in, ` +
            'cards left in each hand count against them, and no one can play another card. ' +
            'Wrong game? You can reopen it within 10 minutes.',
            `Yes, end ${name}`, true, `End “${name}”?`);
        if (!yes) return;

        const btn = document.getElementById('end-game-btn');
        btn.disabled = true;
        try {
            await this.mp.endGame();
            this.endedByMe = true;
            this.endedAt = Date.now();
            await this.finishMultiplayerGame();
        } catch (err) {
            this.showMessage(err.message, 'info');
        } finally {
            btn.disabled = false;
        }
    }

    // Runs on every player's screen when someone ends the game:
    // loads the final score the server worked out and shows the results.
    async finishMultiplayerGame() {
        // Already finished: the ender's own tap and the live update both land here.
        if (this.finishingMp || this.finished || !this.mp.session) return;
        this.finishingMp = true;
        try {
            const row = await this.mp.resume();
            if (!row || row.game_status !== 'ended') return;
            if (row.state) this.restoreState(row.state);
            this.score = row.score;
            this.finished = true;
            this.writeLocalSave(row.player_id, this.serializeState());

            const handPenalty = this.handPenalty();
            const finalScore = row.score;
            const isNewBest = finalScore > this.personalBest;
            if (this.cardsPlayed) {
                this.updateStats();
                this.saveStats();
            }
            this.displayHand();
            this.updateDisplay();
            this.updateEndGameButton();
            this.refreshLeaderboard();
            this.refreshSeason();   // this game counts now
            if (this.confirmResolve) this.closeConfirm(false);
            this.showEndGameModal(finalScore + handPenalty, this.hand.length, handPenalty, finalScore, isNewBest,
                                  this.whoEndedIt(row.player_id));
            this.updateEndGameButton();
        } catch (err) {
            console.error(err);
        } finally {
            this.finishingMp = false;
        }
    }

    // Anyone in the game can end it (so it doesn't stay open if the host falls asleep), once.
    updateEndGameButton() {
        const session = this.mp.session;
        const canEnd = !this.finished;
        document.getElementById('end-game-btn').style.display = canEnd ? '' : 'none';
        document.getElementById('host-end-btn').style.display = canEnd && session ? '' : 'none';
        document.getElementById('undo-btn').style.display = this.finished ? 'none' : '';
        const reopen = this.canReopen();
        document.getElementById('reopen-btn').style.display = reopen ? '' : 'none';
        document.getElementById('modal-reopen-btn').style.display = reopen ? '' : 'none';
    }

    // ↶ Reopen: whoever ended the game can take it back for 10 minutes (the server checks too).
    static REOPEN_MS = 10 * 60 * 1000;

    canReopen() {
        if (!this.finished || !this.mp.session) return false;
        const ev = [...this.feedEvents].reverse().find(e => e.kind === 'game_end');
        const mine = ev ? ev.player_id === this.mp.session.playerId : this.endedByMe;
        const at = ev ? Date.parse(ev.created_at) : this.endedAt;
        return Boolean(mine && at && Date.now() - at < FootballGame.REOPEN_MS);
    }

    async reopenGame() {
        const name = this.gameLabel(this.mp.session) || `game ${this.mp.session.gameCode}`;
        // The results box steps aside so the question is on top; it comes back on "no".
        const results = document.getElementById('end-game-modal');
        const resultsOpen = results.classList.contains('active');
        results.classList.remove('active');
        const yes = await this.askConfirm('↶ Reopen the game?',
            `${name} goes back to where it was before it ended: everyone's cards come back, the points ` +
            'taken for cards left in hand are returned, and play goes on.', 'Reopen It');
        if (!yes) {
            if (resultsOpen) results.classList.add('active');
            return;
        }
        try {
            await this.mp.reopenGame();
            await this.reopenFromServer();
        } catch (err) {
            this.showMessage(err.message, 'info');
            this.updateEndGameButton();
        }
    }

    // The game was reopened (here or by someone else): load everyone's state back.
    async reopenFromServer() {
        if (!this.finished || !this.mp.session || this.reopening) return;
        this.reopening = true;
        try {
            const row = await this.mp.resume();
            if (!row || row.game_status === 'ended') return;
            if (row.state) this.restoreState(row.state);
            this.score = row.score;
            this.finished = false;
            this.endedByMe = false;
            this.endedAt = null;
            this.writeLocalSave(row.player_id, this.serializeState());
            document.getElementById('end-game-modal').classList.remove('active');
            if (this.confirmResolve) this.closeConfirm(false);
            await this.loadFeed();
            this.displayHand();
            this.updateDisplay();
            this.updateEndGameButton();
            this.refreshLeaderboard();
            this.refreshSeason();
            this.renderWelcome();
            this.showMessage('↶ The game is back on. Keep playing!', 'special');
        } catch (err) {
            console.error(err);
        } finally {
            this.reopening = false;
        }
    }

    // "QA Ann ended the game." for the results box, from the feed's 🏁 line.
    whoEndedIt(myId) {
        if (this.endedByMe) return 'You ended the game.';
        const ev = [...this.feedEvents].reverse().find(e => e.kind === 'game_end');
        if (!ev) return 'The game is over.';
        return ev.player_id === myId ? 'You ended the game.' : `${ev.player_name} ended the game.`;
    }

    updateStats() {
        if (this.score > this.personalBest) {
            this.personalBest = this.score;
        }
        this.gamesPlayed++;
        this.averageScore = Math.round(((this.averageScore * (this.gamesPlayed - 1)) + this.score) / this.gamesPlayed);
    }
    
    showEndGameModal(baseScore, cardsInHand, handPenalty, finalScore, isNewBest, subtitle = '') {
        this.hideUndoBar();
        const subtitleEl = document.getElementById('modal-subtitle');
        subtitleEl.textContent = subtitle;
        subtitleEl.style.display = subtitle ? 'block' : 'none';
        document.getElementById('modal-base-score').textContent = baseScore;
        
        if (!this.cardsPlayed) {
            document.getElementById('modal-hand-penalty').textContent = 'Not counted: you didn\'t play';
        } else if (cardsInHand > 0) {
            const cardsList = this.hand.map(card => FootballGame.isJackpot(card)
                ? `${card.name} (free)` : `${card.name} (${this.ptsLabel(card.points)})`).join(', ');
            document.getElementById('modal-hand-penalty').textContent = 
                `${cardsInHand} cards: ${cardsList} = -${handPenalty}`;
        } else {
            document.getElementById('modal-hand-penalty').textContent = '0 cards = 0';
        }
        
        document.getElementById('modal-final-score').textContent = finalScore;
        
        const newBestEl = document.getElementById('modal-new-best');
        if (isNewBest) {
            newBestEl.classList.add('active');
        } else {
            newBestEl.classList.remove('active');
        }
        
        document.getElementById('end-game-modal').classList.add('active');
    }
    
    closeEndGameModal() {
        document.getElementById('end-game-modal').classList.remove('active');
        if (!this.mp.session) this.resetGameState();
        this.updateEndGameButton();
        this.showScreen('welcome-screen');
        this.renderWelcome();
        window.scrollTo({ top: 0 });
    }
    
    showScreen(screenId) {
        this.hideUndoBar();
        this.liftedId = null;
        document.querySelectorAll('.screen').forEach(screen => {
            screen.classList.remove('active');
        });
        document.getElementById(screenId).classList.add('active');
    }
    
    // A snackbar after each play: what it scored, and UNDO under your thumb.
    // ↶ Undo in the top bar: there whenever there's a play to take back.
    updateTopUndo() {
        const btn = document.getElementById('top-undo-btn');
        btn.style.display = !this.finished && this.playHistory.length ? '' : 'none';
        const last = this.playHistory[this.playHistory.length - 1];
        btn.setAttribute('aria-label', last ? `Undo ${last.card.name}` : 'Undo');
    }

    showUndoBar(text) {
        const bar = document.getElementById('undo-bar');
        document.getElementById('undo-bar-text').textContent = text;
        bar.classList.add('active');
        document.body.classList.add('undo-showing');
        clearTimeout(this.undoBarTimer);
        this.undoBarTimer = setTimeout(() => this.hideUndoBar(), 30000);   // long enough to spot a penalty flag
    }

    hideUndoBar() {
        clearTimeout(this.undoBarTimer);
        document.getElementById('undo-bar').classList.remove('active');
        document.body.classList.remove('undo-showing');
    }

    showMessage(text, type = 'info') {
        // The play's own message goes in the UNDO bar instead of a separate pop-up.
        if (this.capturePlayMsg && this.playMsg === null) {
            this.playMsg = text;
            return;
        }
        const container = document.getElementById('message-container');
        while (container.children.length >= 4) container.firstElementChild.remove();
        const message = document.createElement('div');
        message.className = `message message-${type}`;
        message.textContent = text;
        container.appendChild(message);
        
        setTimeout(() => {
            if (message.parentNode) {
                message.remove();
            }
        }, 4000);
    }
}

// Initialize game when page loads
window.addEventListener('load', () => {
    window.game = new FootballGame();
});