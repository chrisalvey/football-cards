#!/bin/sh
# Sets the app version in game.js (APP_VERSION) and in index.html (the ?v= on each file),
# so phones see the update and a plain refresh can't reuse old copies of the files.
# Usage: scripts/bump-version.sh 2026-12-21.1
set -e
V="$1"
[ -n "$V" ] || { echo "usage: $0 VERSION" >&2; exit 1; }
cd "$(dirname "$0")/.."
sed -i -E "s/static APP_VERSION = '[0-9][0-9.-]*'/static APP_VERSION = '$V'/" game.js
sed -i -E "s#(href=\"styles\.css|src=\"(config|multiplayer|game)\.js)(\?v=[^\"]*)?\"#\1?v=$V\"#g" index.html
grep -c "?v=$V\"" index.html | grep -qx 4 || { echo "index.html: expected 4 versioned files" >&2; exit 1; }
[ "$(grep -c "APP_VERSION = '$V'" game.js)" = 1 ] || { echo "game.js: expected 1 APP_VERSION line" >&2; exit 1; }
echo "Version is now $V"
