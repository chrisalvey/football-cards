# Working on Football Cards

- **Always finish by merging and deploying.** When a change is done and tested, merge it
  into `main` and push, so it goes live on GitHub Pages (https://chrisalvey.github.io/football-cards/).
  Don't open pull requests or ask the owner to merge: they don't use pull requests.
- If a change needs a database change, add the file to `supabase/migrations/` and apply it to
  the live Supabase project (football-cards) as part of deploying.
- Bump the version with `scripts/bump-version.sh <new version>` with every deploy that changes
  the app. It sets `APP_VERSION` in `game.js` and the `?v=` on each file in `index.html`, so open
  phones offer the update.
- After deploying, check the live site serves the new code.
- To review played games (chat feedback, card balance), use the `game-review` skill in
  `.claude/skills/game-review/`. Its reports quote players, so they go in `reports/`, which
  is git-ignored: never commit them (this repository is public).
