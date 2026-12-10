#!/usr/bin/env bash
# Creates the signing key of the app. RUN ONCE, ON YOUR OWN COMPUTER, and keep the result safe:
# whoever has this file can publish updates of your app, and without it YOU can never update the app again.
#
#   scripts/make-keystore.sh [alias]
#
# Result (in the folder "signing-secrets", which is ignored by git):
#   noteflow-release.jks     the key itself (back it up in 2 places: password manager, encrypted drive...)
#   KEYSTORE_BASE64.txt      the same file as text, for the GitHub secret KEYSTORE_BASE64
#   secrets.txt              the four GitHub secrets (names and values)
set -euo pipefail
command -v keytool >/dev/null || { echo "keytool not found: install a JDK (17 or newer)."; exit 1; }
ALIAS="${1:-noteflow}"
OUT="signing-secrets"
[ -e "$OUT/noteflow-release.jks" ] && { echo "$OUT/noteflow-release.jks already exists. Refusing to overwrite a signing key."; exit 1; }
mkdir -p "$OUT"
read -r -p "Your name or organisation (shown in the certificate): " CN
read -r -p "Two-letter country code (e.g. IR): " C
PASS="$( (openssl rand -base64 48 2>/dev/null || head -c 48 /dev/urandom | base64) | tr -dc 'A-Za-z0-9' | head -c 28)"
keytool -genkeypair -keystore "$OUT/noteflow-release.jks" -storetype PKCS12 -alias "$ALIAS" \
  -keyalg RSA -keysize 4096 -validity 36500 -storepass "$PASS" -keypass "$PASS" -dname "CN=${CN:-NoteFlow}, C=${C:-IR}"
base64 < "$OUT/noteflow-release.jks" | tr -d '\n' > "$OUT/KEYSTORE_BASE64.txt"
cat > "$OUT/secrets.txt" <<EOT
Add these 4 secrets in GitHub: Settings > Secrets and variables > Actions > New repository secret

KEYSTORE_BASE64   = (the whole content of KEYSTORE_BASE64.txt)
KEYSTORE_PASSWORD = $PASS
KEY_ALIAS         = $ALIAS
KEY_PASSWORD      = $PASS

Or, with the GitHub CLI (inside your repository folder):
  gh secret set KEYSTORE_BASE64   < $OUT/KEYSTORE_BASE64.txt
  gh secret set KEYSTORE_PASSWORD --body '$PASS'
  gh secret set KEY_ALIAS         --body '$ALIAS'
  gh secret set KEY_PASSWORD      --body '$PASS'
EOT
echo
echo "Done. Certificate fingerprint (public, safe to share):"
keytool -list -v -keystore "$OUT/noteflow-release.jks" -storepass "$PASS" | grep -E "SHA256|SHA-256" | head -1
echo
echo "Next: open $OUT/secrets.txt, add the 4 secrets to GitHub, then back the folder up and DELETE it from this computer if you like."
