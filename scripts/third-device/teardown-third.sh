#!/bin/sh
# Remove everything setup-third.sh created. Idempotent; safe to run twice.
#
# Usage:  sh teardown-third.sh       (as peer-test)
# Then, as root:  userdel -r peer-test
set -u

HOME_DIR="${HOME:-/home/peer-test}"
WORK="/tmp/peer-test"

echo "== 1. stop the test instance"
if [ -f "$WORK/dsh.pid" ]; then
  PID=$(cat "$WORK/dsh.pid")
  kill "$PID" 2>/dev/null && echo "   killed pid $PID" || echo "   pid $PID already gone"
fi
pgrep -f "dsh web --profile peer-test" 2>/dev/null | while read -r pid; do
  kill "$pid" 2>/dev/null && echo "   killed stray pid $pid"
done

echo "== 2. remove profile, state, work dir and the borrowed key"
rm -rf "$HOME_DIR/.dsh/profiles/peer-test"
rm -rf "$HOME_DIR/.dsh-peer"
rm -rf "$WORK"
rm -f "$HOME_DIR/.ssh/hub_key"
rm -rf "$HOME_DIR/.local"          # npm prefix holding dsh + the plugin
rm -f "$HOME_DIR/.npmrc"

echo "== 3. verify nothing of ours is left"
left=0
for path in "$HOME_DIR/.dsh/profiles/peer-test" "$HOME_DIR/.dsh-peer" "$WORK" "$HOME_DIR/.ssh/hub_key" "$HOME_DIR/.local"; do
  if [ -e "$path" ]; then echo "   STILL THERE: $path"; left=$((left + 1)); fi
done
if pgrep -f "dsh web --profile peer-test" >/dev/null 2>&1; then echo "   STILL RUNNING: dsh web --profile peer-test"; left=$((left + 1)); fi
echo "   leftovers: $left"
echo "== 4. what remains (should be the account's own home skeleton only)"
ls -A "$HOME_DIR" 2>/dev/null | tr '\n' ' '
echo
[ "$left" -eq 0 ] && echo "== clean: you may now run: sudo userdel -r ${USER:-peer-test}" || echo "== NOT clean, inspect the paths above"
