#!/usr/bin/env pwsh
# Deploy the plugin to a hub and prove the host actually loaded this build.
#
# Every host/user/path is a parameter: this file must never carry a real address.
# `node --check` only proves a file exists and parses; it said nothing when a pnpm install
# had swapped the package for the registry copy, so the deploy also greps for a marker that
# only the current build contains.
param(
  [Parameter(Mandatory = $true)][string] $HubHost,
  [string] $HubUser = 'ubuntu',
  [string] $KeyPath = (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ssh/id_ed25519'),
  [string] $Profile = 'web',
  [string] $Marker = 'snapDecision',
  [string] $SourceDir = ''
)

$ErrorActionPreference = 'Stop'
if (-not $SourceDir) { $SourceDir = $PSScriptRoot }
if (-not $KeyPath) { $KeyPath = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ssh/id_ed25519' }

$target = "$HubUser@$HubHost"
$files = @('index.js', 'client.js', 'room.js', 'ws-mini.mjs', 'enroll.js', 'qr.js', 'install.mjs', 'package.json', 'cordis.patch.yml', 'awareness.md')
$nested = @('vendor/qrcode.mjs', 'vendor/qrcode.LICENSE')

& ssh -i $KeyPath -o BatchMode=yes -q $target "rm -rf /tmp/stage-dsh-peer; mkdir -p /tmp/stage-dsh-peer/vendor"
foreach ($file in $files) {
  $local = Join-Path $SourceDir $file
  if (-not (Test-Path $local)) { throw "missing $file in $SourceDir" }
  & scp -i $KeyPath -o BatchMode=yes -q $local "${target}:/tmp/stage-dsh-peer/$file"
  if ($LASTEXITCODE -ne 0) { throw "scp failed for $file" }
}
# Nested entries keep their directory: the plugin imports the vendored QR generator by path.
foreach ($file in $nested) {
  $local = Join-Path $SourceDir ($file -replace '/', '\')
  if (-not (Test-Path $local)) { throw "missing $file in $SourceDir" }
  & scp -i $KeyPath -o BatchMode=yes -q $local "${target}:/tmp/stage-dsh-peer/$file"
  if ($LASTEXITCODE -ne 0) { throw "scp failed for $file" }
}
Write-Host "uploaded $($files.Count + $nested.Count) files"

$remoteScript = @"
set -eu
P="`$HOME/.dsh/profiles/$Profile"
V="`$P/vendor/dsh-peer-link"
mkdir -p "`$V"
cp -a /tmp/stage-dsh-peer/. "`$V"/
node -e 'const fs=require("node:fs");const f=process.env.HOME+"/.dsh/profiles/$Profile/package.json";const p=JSON.parse(fs.readFileSync(f,"utf8"));p.dependencies=p.dependencies||{};if(!String(p.dependencies["dsh-peer-link"]||"").startsWith("link:")){p.dependencies["dsh-peer-link"]="link:./vendor/dsh-peer-link";fs.writeFileSync(f,JSON.stringify(p,null,2)+"\n");console.log("dependency pinned to link:")}else{console.log("dependency already a link")}'
cd "`$P"
command -v pnpm >/dev/null 2>&1 && pnpm install --prefer-offline --reporter=silent >/tmp/pnpm-install.log 2>&1 || true
sudo systemctl restart dsh
sleep 16
echo "start.stamp: `$(cat "`$HOME/.dsh-peer/start.stamp")"
echo "service: `$(systemctl is-active dsh)"
"@

$temp = [System.IO.Path]::GetTempFileName()
[System.IO.File]::WriteAllText($temp, ($remoteScript -replace "`r`n", "`n"), (New-Object System.Text.UTF8Encoding($false)))
& scp -i $KeyPath -o BatchMode=yes -q $temp "${target}:/tmp/deploy-dsh-peer.sh"
Remove-Item $temp -Force
& ssh -i $KeyPath -o BatchMode=yes $target 'sh /tmp/deploy-dsh-peer.sh' 2>&1 | Out-String | Write-Host

# Verify the served copy really is this build.
$check = "grep -c $Marker `$HOME/.dsh/profiles/$Profile/node_modules/dsh-peer-link/client.js || true"
$count = ((& ssh -i $KeyPath -o BatchMode=yes $target $check 2>&1 | Out-String).Trim() -split "`n" | Select-Object -Last 1)
Write-Host "marker '$Marker' occurrences: $count"
if ([int]$count -lt 1) { throw "deployed copy does not contain the marker: the hub is serving a different build" }
