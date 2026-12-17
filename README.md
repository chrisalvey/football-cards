# 🏈 Football Cards

Watch a football game and play matching cards when events happen. Play solo, or
host a game so friends can join with a code and compete on a live leaderboard.

## How multiplayer works

- **Host:** enter your name and a 4–8 digit PIN, tap **Host New Game**, then tap
  **Share Invite** to send friends a link (or just tell them the 5-character code).
  The link opens the game with the code already filled in.
- **Join:** enter the code, your name and a PIN.
- **Re-join:** if you clear your browser, switch phones or lose your progress,
  enter the same code, name and PIN. Your score, hand and deck come back exactly as
  they were. On the same device, refreshing the page reconnects automatically.
- Every play is saved to the database. The leaderboard updates live for everyone.
- **Play-by-Play:** a live feed under the leaderboard shows every card each player
  plays, undoes or discards, bonuses, who takes the lead, and the end-of-game hand
  penalties. Big moments (5+ points, multipliers, legendary cards, undos, lead
  changes, joins) also pop up on everyone's screen.
- **On your phone:** a scoreboard bar stays pinned at the top (your score, rank,
  the leader, the game code, and a live ticker of the latest play). Bottom tabs
  switch between 🃏 Cards, 🏆 Board and 📣 Feed; the Feed tab shows how many plays
  you haven't seen. **Text: Short/Full** collapses card descriptions to one line.
- **Reactions:** tap anyone's play in the feed to react with 👏 🔥 😂, or 🚩 if you
  don't believe it happened. They get a pop-up.
- **Ending:** only the host sees **End Game**. After an "are you sure?" check it
  ends the game for everyone: cards left in each hand count against that player,
  every screen shows its final score, and no one can play or join after that.
- Five wrong PINs for a name lock it for 5 minutes.

Solo games are saved in the browser, so a refresh offers **Resume Solo Game**.
If multiplayer isn't configured, the game runs in solo mode only.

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
