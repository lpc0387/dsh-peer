#!/bin/sh
# Prepare a throwaway DSH instance for the three-device test.
#
# Runs as an UNPRIVILEGED test account (peer-test) and touches nothing outside
# that account's home plus /tmp/peer-test. Everything here is removed by
# teardown.sh; `userdel -r` then removes the account itself.
#
# Usage:  sh setup-third.sh            (as peer-test)
set -eu

HOME_DIR="${HOME:-/home/peer-test}"
KEY_SRC="${1:-/tmp/peer-test-key}"       # hub key handed over out of band
PROFILE="peer-test"
DSH_HOME_DIR="$HOME_DIR/.dsh"
PROFILE_DIR="$DSH_HOME_DIR/profiles/$PROFILE"
WORK="/tmp/peer-test"

echo "== 1. npm prefix inside the home (no sudo, no system dirs)"
npm config set prefix "$HOME_DIR/.local"
export PATH="$HOME_DIR/.local/bin:$PATH"

echo "== 2. install dsh and the plugin globally into that prefix"
npm i -g @deepseek-ai/dsh
npm i -g dsh-peer-link

echo "== 3. dedicated profile"
mkdir -p "$PROFILE_DIR" "$WORK"
cat > "$PROFILE_DIR/package.json" <<'JSON'
{
  "name": "peer-test",
  "private": true,
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-peer-link"
      ]
    }
  }
}
JSON

cat > "$PROFILE_DIR/cordis.patch.yml" <<'YAML'
# Throwaway profile created by dsh-peer's three-device test. Delete this directory.
- id: dsh-peer
  name: 'dsh-peer-link'
  config:
    role: local
    self: { name: seat-b, tags: [测试, 第三方] }
    room:
      enabled: true
      hubPeer: seat-hub
      seat: seat-b
      name: 测试机
      human: lpc
      replyWakes: true
    peers:
      - id: seat-hub
        name: 机房服务器
        host: hub.example.com
        user: ubuntu
        keyPath: /home/peer-test/.ssh/hub_key
    channel:
      sessionId: session-peer-channel
      cwd: /tmp/peer-test
    probeIntervalMs: 30000
    probeTimeoutMs: 9000
YAML

echo "== 4. temporary hub key (600, removed by teardown)"
if [ -f "$KEY_SRC" ]; then
  install -m 600 "$KEY_SRC" "$HOME_DIR/.ssh/hub_key"
  echo "   key installed: $HOME_DIR/.ssh/hub_key"
else
  echo "   WARNING: $KEY_SRC not found; the room link will stay offline"
fi

echo "== 5. start the instance (port 4155, this account only)"
cd "$WORK"
nohup dsh web --profile "$PROFILE" --no-open --host 127.0.0.1 --port 4155 \
  > "$WORK/dsh.log" 2>&1 &
echo $! > "$WORK/dsh.pid"
sleep 8
echo "   pid $(cat "$WORK/dsh.pid")"
tail -n 5 "$WORK/dsh.log" || true

echo "== done: profile $PROFILE_DIR, state $HOME_DIR/.dsh-peer, work $WORK"
