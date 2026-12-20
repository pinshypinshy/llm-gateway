#!/bin/sh
# Set up this Mac's Claude Code to go through llm-gateway (design doc, chapter 10, "Client setup").
#
#   curl -fsSL https://<gateway>/install | sh
#
# 1. Install Claude Code if it is missing, and put ~/.local/bin on PATH. The steps are those of the official
#    installer (https://claude.ai/install.sh), with progress shown and the faster of IPv4 and IPv6 chosen:
#    the official one shows nothing while it downloads about 300 MB, and some networks are very slow over one of them.
# 2. Ask for the key issued for this machine, and check it against the gateway.
# 3. Save the key to ~/.config/llm-gateway/gateway.key (readable only by you).
# 4. Install the switch command (llm-gateway on|off|status|doctor|update) to ~/.local/bin, and ask whether to
#    go through the gateway now. Only a yes turns it on; a no leaves the current state as it is.
#
# Running it again is safe: it replaces the key and the switch command, and keeps what `off` restores.
# The gateway replaces __LLM_GATEWAY_URL__ with its own URL when it serves this file.

set -eu

URL='__LLM_GATEWAY_URL__'
BIN="$HOME/.local/bin"
CONF="$HOME/.config/llm-gateway"
KEY_FILE="$CONF/gateway.key"
# Where Claude Code is downloaded from. Tests point it at a local server.
DL="${LLM_GATEWAY_CLAUDE_DOWNLOADS:-https://downloads.claude.ai/claude-code-releases}"

say() { printf '%s\n' "$*"; }
die() { printf 'llm-gateway setup: %s\n' "$*" >&2; exit 1; }

# The script itself comes through a pipe, so questions are read from the terminal.
[ -r /dev/tty ] || die 'needs a terminal to ask for the key. Run it in Terminal.'
[ "$(uname -s)" = Darwin ] || die 'this script is for macOS. On Windows, use install.ps1.'

# Bytes per second over one address family (-4 or -6), from the first few MB of the file.
# A failed connection gives 0; a slow one is cut off after a few seconds and still gives its speed.
speed() {
  s=$(curl "$1" -s -o /dev/null -r 0-2999999 --connect-timeout 4 --max-time 6 -w '%{speed_download}' "$2" 2>/dev/null || true)
  s=${s%%.*}
  case "$s" in ''|*[!0-9]*) echo 0 ;; *) echo "$s" ;; esac
}
mb() { awk -v b="$1" 'BEGIN { printf "%.1f", b / 1048576 }'; }

install_claude() {
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    arm64) arch=arm64 ;;
    *) die "this Mac's CPU ($(uname -m)) is not supported by Claude Code." ;;
  esac
  # A shell running under Rosetta on an Apple silicon Mac still gets the native build
  if [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then arch=arm64; fi
  platform="darwin-$arch"

  say '  Checking the latest version...'
  version=$(curl -fsSL --connect-timeout 10 --max-time 60 "$DL/latest") || die "could not reach $DL. Check the internet connection."
  printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+.][0-9A-Za-z.-]+)?$' || die 'got an unexpected answer for the latest version.'
  manifest=$(curl -fsSL --connect-timeout 10 --max-time 60 "$DL/$version/manifest.json") || die 'could not get the list of checksums.'
  checksum=$(printf '%s' "$manifest" | plutil -extract "platforms.$platform.checksum" raw -o - - 2>/dev/null || true)
  size=$(printf '%s' "$manifest" | plutil -extract "platforms.$platform.size" raw -o - - 2>/dev/null || echo 0)
  printf '%s' "$checksum" | grep -Eq '^[0-9a-f]{64}$' || die "no checksum for $platform in the list."
  url="$DL/$version/$platform/claude"

  say '  Choosing the faster connection (IPv4 or IPv6)...'
  v4=$(speed -4 "$url")
  v6=$(speed -6 "$url")
  if [ "$v4" -eq 0 ] && [ "$v6" -eq 0 ]; then die "could not download from $DL. Check the internet connection."; fi
  if [ "$v4" -ge "$v6" ]; then family=-4; name=IPv4; best=$v4; else family=-6; name=IPv6; best=$v6; fi
  say "  IPv4: $(mb "$v4") MB/s, IPv6: $(mb "$v6") MB/s. Using $name."

  say "  Downloading Claude Code $version ($(mb "$size") MB)..."
  mkdir -p "$HOME/.claude/downloads"
  file="$HOME/.claude/downloads/claude-$version-$platform"
  # --speed-limit/--speed-time: give up if it almost stops for a minute, instead of hanging with no end
  if ! curl "$family" -fL --progress-bar --retry 2 --speed-limit 1024 --speed-time 60 -o "$file" "$url"; then
    rm -f "$file"
    die 'the download failed or stalled. Run this again; if it keeps failing, send the messages above to whoever manages the gateway.'
  fi
  say '  Checking the file...'
  if [ "$(shasum -a 256 "$file" | cut -d' ' -f1)" != "$checksum" ]; then
    rm -f "$file"
    die 'the downloaded file is damaged or not the official one (checksum mismatch). Nothing was installed. Run this again.'
  fi
  chmod +x "$file"
  say '  Installing...'
  code=0
  (cd "$HOME/.claude/downloads" && "$file" install) || code=$?
  rm -f "$file"
  [ "$code" -eq 0 ] || die "Claude Code's installer failed (exit code $code). See the messages above."
}

# 1. Claude Code
say '[1/4] Claude Code'
if command -v claude >/dev/null 2>&1 || [ -x "$BIN/claude" ]; then
  say '  Already installed.'
else
  install_claude
  [ -x "$BIN/claude" ] || command -v claude >/dev/null 2>&1 || die 'Claude Code was not installed. See the messages above.'
  say '  Installed.'
fi

# The installer does not change PATH, so add ~/.local/bin for new terminals.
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
      say "  Added ~/.local/bin to PATH in $RC."
    fi
    ;;
esac

# 2. The key. Typed characters are not shown.
say '[2/4] Key'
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
say '[3/4] Saving the key'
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

# 4. The switch command, then ask whether to go through the gateway.
say '[4/4] Switch command'
mkdir -p "$BIN"
curl -fsSL "$URL/client/llm-gateway" -o "$BIN/llm-gateway.tmp" || die 'could not download the switch command.'
chmod 755 "$BIN/llm-gateway.tmp"
mv "$BIN/llm-gateway.tmp" "$BIN/llm-gateway"
# `llm-gateway on` without a URL reads it from here, so keep it even when the answer is no
( umask 077 && printf '%s\n' "$URL" >"$CONF/url" )

# Asked until the answer is y or n: an Enter alone does not decide (design doc, chapter 10)
while :; do
  printf 'Go through llm-gateway now? Answer n to keep using your own Claude subscription. (y/n): ' >/dev/tty
  ANSWER=''
  IFS= read -r ANSWER </dev/tty || die 'no answer was given.'
  case "$ANSWER" in
    y|Y|yes|YES|Yes) "$BIN/llm-gateway" on "$URL"; ON=1; break ;;
    n|N|no|NO|No) ON=0; break ;;
    *) say 'Type y or n, then press return.' ;;
  esac
done

say ''
if [ "$ON" = 1 ]; then
  say 'Done. Open a new terminal and run: claude'
  say 'To use your own subscription again: llm-gateway off   (and back: llm-gateway on)'
elif [ -f "$CONF/client-state.json" ]; then
  say 'Done. Nothing was switched: Claude Code still goes through llm-gateway.'
  say 'To use your own subscription: llm-gateway off'
else
  say 'Done. Nothing was switched: Claude Code keeps using your own Claude subscription.'
  say 'To go through llm-gateway later: llm-gateway on'
fi
