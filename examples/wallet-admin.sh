#!/bin/sh
# An example: the owner's commands for a wallet that runs as the systemd service of
# ergodex-agent-wallet.service, run from root's terminal as the service's user with its settings.
# Change the user name and the paths to yours; nothing installs this for you.
#
#   wallet-admin.sh stop                     stop the agent now
#   wallet-admin.sh resume                   let it act and sign again; asks for the word RESUME at the keyboard
#   wallet-admin.sh wallet address|policy|check|policy-set|export|sweep
#
# The agent's tools (call, tools, serve-http, stdio) are not run from here: the service does that, and a
# second signer beside it would race it for the same boxes and the same day's limits.
set -eu
[ "$(id -u)" -eq 0 ] || { echo "wallet-admin: run it as root" >&2; exit 1; }
credential=""
case "${1:-}" in
  stop|resume) ;;
  # The keystore password as the service's own credential: read by systemd, never typed into a shell.
  wallet) credential="-p LoadCredential=wallet-password:/etc/agent-wallet/wallet-password" ;;
  *) echo "usage: wallet-admin.sh stop | resume | wallet address|policy|check|policy-set|export|sweep" >&2; exit 2 ;;
esac
# A terminal when there is one (resume, policy-set, export and sweep ask at the keyboard).
if [ -t 0 ] && [ -t 1 ]; then io=--pty; else io=--pipe; fi
# shellcheck disable=SC2086
exec systemd-run --quiet --wait --collect "$io" \
  --uid=agent-wallet --gid=agent-wallet \
  -p UMask=0077 $credential \
  -E ERGODEX_AGENT_WALLET=/var/lib/agent-wallet/wallet \
  /usr/local/bin/ergodex-agent-wallet "$@"
