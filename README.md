# 🏈 Football Cards

Watch a football game and play matching cards when events happen. Host a game so
friends can join with a code and compete on a live leaderboard.

## How multiplayer works

- **Host:** on the start screen pick **Host a Game**, enter your name, tap **Create Game**, then tap 📨
  to send friends a link (or just tell them the 5-character game code). The link
  opens the game with the code already filled in.
- **Join:** pick **Join a Game** and enter the game code and your name. That's all:
  there is no password.
- **Several games in a day:** when hosting, give the game a name (e.g. "Iowa vs
  Tennessee · 11 AM"). It shows in the invite text and at the top of the game. A host
  can create several games at once and send a different link for each. The start
  screen lists **Your Games** (every game on this phone: open, see results, or ✕ to
  remove it from the phone) and **Games Happening Now** (live games from the last 18
  hours, one tap to join with your saved name). **‹ Games** at the top of the game
  screen goes back to the list, and the end-of-game box has **Play Another Game**.
  Invite links work even when you're already in another game.
- **Kickoff times:** a host can set a game's kickoff (Central time) and set games up
  days ahead. Before kickoff, players can join, look at their hand and chat; cards
  unlock automatically at kickoff. Games show "Tomorrow 11:00 AM CT · in 1 day 2 h"
  in the lists, at the top of the game and in the invite. The host can **Start Now**
  or **Change Time**, and everyone's screen updates. Games without a time start right
  away, as before. Upcoming games stay in **Upcoming & Live Games** until 10 hours
  after kickoff.
- **Re-join:** if you clear your browser, switch phones or lose your progress,
  enter the same game code and name. Your score, hand and deck come
  back exactly as they were. On the same device, refreshing the page reconnects
  automatically, and when a sleeping phone wakes up it catches up on the feed,
  the leaderboard and any save that didn't go through.
- **Your name:** once a game code is filled in, the name box has a drop-down of everyone
  who has played before (or type a new name). Picking the same name keeps your games together.
- **Season Standings:** on the 🏆 Board tab once the game kicks off, for people in the game.
  In each finished game you beat everyone you finish ahead of; the % is opponents beaten
  (a tie counts half). Games with fewer than 10 cards played don't count, and it takes 3
  games to be ranked. Names match ignoring capitals and extra spaces. Test games
  ("QA ...") are left out.
- **Playing a card:** tap a card to lift it, then tap it again to play it. After
  each play a bar at the bottom shows what it scored, with **UNDO**.
- **How to Play:** the ❓ button on the start screen and the **?** in the scoreboard
  bar open the rules.
- Every play is saved to the database. The leaderboard updates live for everyone.
- **Play-by-Play:** a live feed under the leaderboard shows every card each player
  plays, undoes or discards, bonuses, who takes the lead, and the end-of-game hand
  penalties. Big moments (5+ points, multipliers, legendary cards, undos, lead
  changes, joins) also pop up on everyone's screen.
- **On your phone:** a scoreboard bar stays pinned at the top (your score, rank,
  the leader, the game code, and a live ticker of the latest play). Bottom tabs
  switch between 🃏 Cards, 🏆 Board and 📣 Feed; the Feed tab shows how many plays
  you haven't seen. **Text: Short/Full** collapses card descriptions to one line.
- **Chat:** the 💬 Feed & Chat tab has a message box and quick messages
  ("🔥 Let's go!", "🚩 That didn't happen"…). Messages sit in the feed next to the
  plays, pop up for players on other tabs, and can get reactions too. Up to 200
  characters, at most 5 every 10 seconds. Chat stays open after the game ends.
  **All / 💬 Chat / 🏈 Plays** above the feed shows just the chat or just the plays.
- **Lift a card to see what it scores:** the hint shows the points with Double Next
  and milestone bonuses. One-time tips explain Double Next, Trade Deadline and Swaps
  the first time you hold one.
- **🔀 Trade Deadline** (special card, rainbow border, 3 per deck, multiplayer
  only): swaps a random card from your hand with a random card from a random
  other player's hand. The server makes the swap (`trade_card`), so both hands
  change at once. Both players get a pop-up (card lost ➜ card got) that needs a tap,
  the new card is tagged "🔀 New from …", and the feed line names both cards
  (`game_events.extra`); trades show under both the Chat and Plays filters.
  It can't be undone.
- **🔄 Swap:** for a hand full of cards that won't come up. Each player gets 2 per
  game: the 1st from the start, the 2nd once they go 15 minutes without playing a
  card. The clock starts at their first card (so joining early doesn't count) and
  restarts with each card they play. A Swap trades any cards you pick for new
  ones from the deck, and shows in the feed.
- **Reactions:** tap anyone's play in the feed to react with 👏 🔥 😂, or 🚩 if you
  don't believe it happened. They get a pop-up.
- **Undo:** after each play an UNDO bar stays up for 30 seconds, and **↶ Undo** in the
  top bar is there whenever there's a play to take back (handy for a flag on the play).
  Each tap takes back the latest play, up to 5. A Discard, Swap or Trade Deadline
  clears the history.
- **Ending:** anyone in the game can tap **End Game** (so a game doesn't stay open if the host falls asleep). After a big red **ARE YOU SURE?** check it
  ends the game for everyone: cards left in each hand count against that player
  (except ⭐ rare and 🏆 legendary cards, which are free to hold),
  every screen shows its final score, and no one can play or join after that.
  Everyone also has **🏁 End** in the top bar, with **📣 Send Last Call** (posts a
  warning in chat, and hands stop refilling; if the game goes on, players down to 2 cards
  can draw back to 7 after 10 minutes). Players who never played a card aren't scored. When the game ends the chat posts every final score and
  congratulates the winner. Whoever ended it can **↶ Reopen** it within 10 minutes
  (the `reopen_game` database function gives back the hand penalties).
- **Invite:** 📨 opens a QR code of the invite link (for friends in the same room)
  and a button to send the link.
- **Discard:** tap the Discard card, pick the card to throw away, then confirm. It goes
  on the played pile, so it only comes back when the deck reshuffles.
- **The deck** (108 cards per player) is the `CARD_TYPES` list in `game.js`. Rare
  plays (Safety, Replay Review, Pick Six, Hail Mary, Doinker, Two-Point Conversion, Red
  Zone Stop, Blocked Kick) have 1 copy each.
- **📺 RedZone games** (a checkbox when hosting, `games.redzone`): phones deal twice
  the common cards except Punt (176 cards), and a tip explains that anything shown,
  replayed or announced counts. Point changes there also apply to games in progress.
  To see how cards are doing in real games, use the `game-review` skill.
- **Updates:** phones check for a new version every 5 minutes and when the app comes
  back to the front. On the games list it updates by itself; in a game it shows a
  pop-up (once per version) and a yellow **Update** bar; both save, reload and go
  back to the game. It compares
  `APP_VERSION` in `game.js`, so **bump the version with `scripts/bump-version.sh` with every deploy**.
- Anyone who types an existing player's name gets that player's game. That's on
  purpose, to keep joining simple. (The database still takes a PIN; the app sends
  the same one, 0000, for everyone.)

- **Game codes** are 5 uppercase letters and digits (no 0, O, 1 or I). Whatever
  case people type, it's shown and sent in uppercase. A wrong code gets
  "Did you mean …?" with the closest game being played now; tap it to join.

## Setting up the database (Supabase)

Multiplayer uses [Supabase](https://supabase.com): hosted Postgres with live
updates, usable straight from a static site with no server to run. The free tier
is plenty for this game.

1. Create a project at supabase.com.
2. Open **SQL Editor**, paste in
   each file in `supabase/migrations/`, oldest first, and run it.
   (Or, with the Supabase CLI: `supabase link` then `supabase db push`.)
3. Under **Project Settings → API**, copy the **Project URL** and the
   **anon public** key into `config.js`.
4. Deploy the files as before (any static host, e.g. GitHub Pages).

The anon key is meant to be public. Row-level security means the browser can only
read game codes, names and scores, and can change data only through the game's
functions. A player can update only their own score, using the token their browser
got when they joined or their PIN. PINs are stored as bcrypt hashes.

Scores are calculated in the browser, so a determined player could fake one. That
is fine for a game among friends, but it is not a cheat-proof setup.

## Files

| File | Purpose |
| --- | --- |
| `index.html`, `styles.css` | Screens and styling |
| `game.js` | Game rules, save/restore, lobby and leaderboard |
| `multiplayer.js` | Calls to the Supabase database |
| `config.js` | Your Supabase URL and anon key |
| `supabase/migrations/` | Database tables, security rules and functions |
