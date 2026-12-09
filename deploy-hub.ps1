#!/usr/bin/env pwsh
# Deploy the plugin to the hub and prove it booted. Copying index.js alone is what broke
# the hub once (room.js was left behind, the bundle failed to import).
$ErrorActionPreference = 'Stop'
$key = "$env:USERPROFILE\.ssh\id_ed25519"
$host_ = 'user@hub.example.com'
$dir = '~\Documents\deepseek-harness\default-workspace\dsh-peer'
$dest = '$HOME/.dsh/profiles/web/node_modules/dsh-peer-link'

foreach ($file in @('index.js', 'client.js', 'room.js', 'install.mjs', 'package.json', 'cordis.patch.yml', 'awareness.md')) {
  & scp -i $key -o BatchMode=yes -q (Join-Path $dir $file) "${host_}:$dest/$file"
  if ($LASTEXITCODE -ne 0) { throw "scp failed for $file" }
}
Write-Host "uploaded 7 files"

# The local copy is a junction, but the hub is a real directory: verify the import set.
& ssh -i $key -o BatchMode=yes $host_ "node --check $dest/index.js && node --check $dest/room.js && node --check $dest/client.js" 2>&1 | Out-String | Write-Host

& ssh -i $key -o BatchMode=yes $host_ 'sudo systemctl restart dsh; sleep 16; echo "start.stamp: $(cat $HOME/.dsh-peer/start.stamp)"; echo "service: $(systemctl is-active dsh)"; printf "state: "; curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3080/peer/api/state' 2>&1 | Out-String | Write-Host
