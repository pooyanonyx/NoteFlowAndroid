#!/usr/bin/env bash
# Copies a NEWER build of the NoteFlow web app into the Android project, so the phone app keeps the same
# features and the same file formats (.nfws .nfnote .nfboard, annotated PDFs) as the web / desktop versions.
#
#   scripts/sync-web.sh /path/to/NoteFlow        (a checkout of the web repository)
#
# Only the runtime files listed in scripts/web-files.json are copied (no tests, no service worker).
# Afterwards run:  npm ci && npx playwright install chromium && npm run test:bridge
set -euo pipefail
SRC="${1:?usage: scripts/sync-web.sh <path to the NoteFlow web checkout>}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DST="$ROOT/app/src/main/assets/noteflow"

[ -f "$SRC/index.html" ] && [ -f "$SRC/js/app.js" ] || { echo "error: $SRC does not look like the NoteFlow web app (index.html / js/app.js missing)"; exit 1; }

rm -rf "$DST"; mkdir -p "$DST"
for item in $(node -e 'for (const f of require("'"$ROOT"'/scripts/web-files.json").copy) console.log(f)'); do
  [ -e "$SRC/$item" ] || { echo "error: $SRC/$item is missing"; exit 1; }
  cp -R "$SRC/$item" "$DST/$item"
done
[ -f "$SRC/LICENSE" ] && cp "$SRC/LICENSE" "$ROOT/licenses/NoteFlow-web-LICENSE.txt"

{ echo "NoteFlow web engine bundled in this build"
  echo "synced: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if git -C "$SRC" rev-parse HEAD >/dev/null 2>&1; then echo "commit: $(git -C "$SRC" rev-parse HEAD)"; fi
  if [ -f "$SRC/package.json" ]; then echo "package.json version: $(node -p 'require("'"$SRC"'/package.json").version')"; fi
} > "$ROOT/licenses/web-engine-version.txt"

# The bridge relies on a few names of the web app. Warn early if a new web version renamed them.
warn=0
check() { grep -q "$2" "$DST/$1" || { echo "WARNING: '$2' not found in $1 - android/bridge.js may need an update"; warn=1; }; }
check js/app.js 'async saveBlob('
check js/app.js 'async exportWorkspace('
check js/app.js 'async onDrop('
check js/app.js 'window.noteflow = app'
check js/app.js 'flushAutosave'
check index.html 'start().catch('
check index.html '<head>'
echo "Copied the web engine into app/src/main/assets/noteflow ($(find "$DST" -type f | wc -l) files)."
[ "$warn" = 0 ] && echo "All names the bridge relies on are present." || echo "Check the warnings above, then run: npm run test:bridge"
