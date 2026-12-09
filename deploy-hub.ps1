#!/usr/bin/env pwsh
# Deploy the plugin to a hub and prove it booted.
#
# Every host/user/path is a parameter: this file must never carry a real address.
# Copying index.js alone is what broke a hub once (room.js was left behind and the
# bundle failed to import), so all runtime files are uploaded together.
param(
  [Parameter(Mandatory = $true)][string] $HubHost,
  [string] $HubUser = 'ubuntu',
  [string] $KeyPath = (Join-Path $HOME '.ssh/id_ed25519'),
  [string] $Profile = 'web',
  [string] $RemoteDest,
  [string] $SourceDir = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'
if (-not $RemoteDest) { $RemoteDest = "/`$HOME/.dsh/profiles/$Profile/node_modules/dsh-peer-link" }
$target = "$HubUser@$HubHost"
$files = @('index.js', 'client.js', 'room.js', 'install.mjs', 'package.json', 'cordis.patch.yml', 'awareness.md')

foreach ($file in $files) {
  $local = Join-Path $SourceDir $file
  if (-not (Test-Path $local)) { throw "missing $file in $SourceDir" }
  & scp -i $KeyPath -o BatchMode=yes -q $local "${target}:$RemoteDest/$file"
  if ($LASTEXITCODE -ne 0) { throw "scp failed for $file" }
}
Write-Host "uploaded $($files.Count) files to $HubHost"

& ssh -i $KeyPath -o BatchMode=yes $target "node --check $RemoteDest/index.js && node --check $RemoteDest/room.js && node --check $RemoteDest/client.js" 2>&1 | Out-String | Write-Host

& ssh -i $KeyPath -o BatchMode=yes $target 'sudo systemctl restart dsh; sleep 16; echo "start.stamp: $(cat $HOME/.dsh-peer/start.stamp)"; echo "service: $(systemctl is-active dsh)"' 2>&1 | Out-String | Write-Host
