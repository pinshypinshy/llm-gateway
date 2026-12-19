#!/bin/sh
# Set up this Mac's Claude Code to go through llm-gateway (design doc, chapter 10, "Client setup").
#
#   curl -fsSL https://<gateway>/install | sh
#
# 1. Install Claude Code with the official installer if it is missing, and put ~/.local/bin on PATH.
# 2. Ask for the key issued for this machine, and check it against the gateway.
# 3. Save the key to ~/.config/llm-gateway/gateway.key (readable only by you).
# 4. Install the switch command (llm-gateway on|off|status) to ~/.local/bin and turn it on.
#
# Running it again is safe: it replaces the key and the switch command, and keeps what `off` restores.
# The gateway replaces __LLM_GATEWAY_URL__ with its own URL when it serves this file.

set -eu

URL='__LLM_GATEWAY_URL__'
BIN="$HOME/.local/bin"
CONF="$HOME/.config/llm-gateway"
KEY_FILE="$CONF/gateway.key"

say() { printf '%s\n' "$*"; }
die() { printf 'llm-gateway setup: %s\n' "$*" >&2; exit 1; }

# The script itself comes through a pipe, so questions are read from the terminal.
[ -r /dev/tty ] || die 'needs a terminal to ask for the key. Run it in Terminal.'
[ "$(uname -s)" = Darwin ] || die 'this script is for macOS. On Windows, use install.ps1.'

# 1. Claude Code
if command -v claude >/dev/null 2>&1 || [ -x "$BIN/claude" ]; then
  say 'Claude Code is already installed.'
else
  say 'Installing Claude Code with the official installer...'
  curl -fsSL https://claude.ai/install.sh | bash
  [ -x "$BIN/claude" ] || command -v claude >/dev/null 2>&1 || die 'Claude Code was not installed. See the messages above.'
fi

# The official installer does not change PATH, so add ~/.local/bin for new terminals.
case ":$PATH:" in
  *":$BIN:"*) ;;
  *)
    case "${SHELL:-}" in
      */bash) RC="$HOME/.bash_profile" ;;
      *) RC="$HOME/.zshrc" ;;
    esac
    LINE='export PATH="$HOME/.local/bin:$PATH"'
    if [ -f "$RC" ] && grep -qxF "$LINE" "$RC"; then :; else
      printf '\n# Added by llm-gateway setup\n%s\n' "$LINE" >>"$RC"
      say "Added ~/.local/bin to PATH in $RC."
    fi
    ;;
esac

# 2. The key. Typed characters are not shown.
restore_echo() { stty echo </dev/tty 2>/dev/null || true; }
trap restore_echo EXIT INT TERM
while :; do
  # Turn echo off before the prompt, so a key typed right away is not shown either
  stty -echo </dev/tty
  printf 'Key for llm-gateway (lgw-...): ' >/dev/tty
  KEY=''
  IFS= read -r KEY </dev/tty || true
  stty echo </dev/tty
  printf '\n' >/dev/tty
  KEY=$(printf '%s' "$KEY" | tr -d '[:space:]')
  case "$KEY" in
    lgw-*) ;;
    '') die 'no key was entered.' ;;
    *) say 'That does not look like a key (it starts with lgw-). Try again.'; continue ;;
  esac
  # The key goes to curl on stdin, not on the command line, so other processes cannot see it.
  CODE=$(printf 'x-api-key: %s\n' "$KEY" | curl -sS -o /dev/null -w '%{http_code}' -H @- "$URL/v1/models" || true)
  case "$CODE" in
    200) say 'The key works.'; break ;;
    401) say 'The gateway did not accept this key. Try again.' ;;
    429) die 'too many failed attempts. Wait a while and run this again.' ;;
    *) die "could not check the key (HTTP ${CODE:-none}). Is $URL reachable?" ;;
  esac
done

# 3. Save the key. Other .key files are set aside, because the switch command uses the only one there.
mkdir -p "$CONF"
chmod 700 "$CONF"
STAMP=$(date +%Y%m%d%H%M%S)
for f in "$CONF"/*.key; do
  [ -e "$f" ] || continue
  [ "$f" = "$KEY_FILE" ] && continue
  mv "$f" "$f.bak-$STAMP"
  say "Set aside the old key file: $f.bak-$STAMP"
done
( umask 077 && printf '%s\n' "$KEY" >"$KEY_FILE.tmp" ) && mv "$KEY_FILE.tmp" "$KEY_FILE"
KEY=''

# 4. The switch command, then turn it on.
mkdir -p "$BIN"
curl -fsSL "$URL/client/llm-gateway" -o "$BIN/llm-gateway.tmp" || die 'could not download the switch command.'
chmod 755 "$BIN/llm-gateway.tmp"
mv "$BIN/llm-gateway.tmp" "$BIN/llm-gateway"
"$BIN/llm-gateway" on "$URL"

say ''
say 'Done. Open a new terminal and run: claude'
say 'To connect directly again: llm-gateway off   (and back: llm-gateway on)'
