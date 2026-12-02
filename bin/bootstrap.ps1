# Agent entry point for Windows, including machines without Node.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Test-Node([string]$Path) {
  if (-not $Path) { return $false }
  try {
    & $Path -e "process.exit(Number(process.versions.node.split('.')[0]) -ge 22 ? 0 : 1)" 2>$null
    return $LASTEXITCODE -eq 0
  } catch {
    return $false
  }
}

$npx = Get-Command npx -ErrorAction SilentlyContinue
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
$nodePath = if ($nodeCommand) { if ($nodeCommand.Source) { $nodeCommand.Source } else { $nodeCommand.Path } } else { $null }
if ($npx -and (Test-Node $nodePath)) {
  & npx -y tab-ferre@latest setup --json @args
  exit $LASTEXITCODE
}

$state = if ($env:TAB_FERRE_HOME) { $env:TAB_FERRE_HOME } else { Join-Path $HOME '.tab-ferre' }
$nodeHome = Join-Path $state 'node'
$localNode = Join-Path $nodeHome 'node.exe'
$localNpx = Join-Path $nodeHome 'node_modules\npm\bin\npx-cli.js'
if ((Test-Path $localNode) -and (Test-Node $localNode)) {
  & $localNode $localNpx -y tab-ferre@latest setup --json @args
  exit $LASTEXITCODE
}

$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$dist = 'https://nodejs.org/dist/latest-v24.x'
$lock = Join-Path $state 'node-install.lock'
New-Item -ItemType Directory -Force -Path $state | Out-Null
try {
  New-Item -ItemType Directory -Path $lock -ErrorAction Stop | Out-Null
} catch {
  Write-Error 'Another Node bootstrap may be running. Retry when it finishes.'
  exit 1
}

$temp = Join-Path $state ('node-download.' + [guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $temp | Out-Null
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$dist/SHASUMS256.txt").Content
  if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
  $match = [regex]::Match($sums, "(?m)^([0-9a-f]{64})\s+(node-v24\.\d+\.\d+-win-$arch\.zip)$")
  if (-not $match.Success) { throw 'A supported Node.js release could not be resolved.' }
  $checksum = $match.Groups[1].Value
  $archive = $match.Groups[2].Value
  $archivePath = Join-Path $temp $archive
  Invoke-WebRequest -UseBasicParsing -Uri "$dist/$archive" -OutFile $archivePath
  $actual = (Get-FileHash -Algorithm SHA256 -Path $archivePath).Hash.ToLowerInvariant()
  if ($actual -ne $checksum) { throw 'Node.js archive checksum mismatch.' }
  $unpacked = Join-Path $temp 'unpacked'
  Expand-Archive -Path $archivePath -DestinationPath $unpacked
  $root = Get-ChildItem -Path $unpacked -Directory | Select-Object -First 1
  if (-not $root -or -not (Test-Node (Join-Path $root.FullName 'node.exe'))) {
    throw 'Downloaded Node.js is unusable.'
  }
  if (Test-Path $nodeHome) {
    throw 'The private Node directory already exists but is unusable; inspect it before retrying.'
  }
  Move-Item -Path $root.FullName -Destination $nodeHome
} finally {
  Remove-Item -Recurse -Force -Path $temp -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force -Path $lock -ErrorAction SilentlyContinue
}

& $localNode $localNpx -y tab-ferre@latest setup --json @args
exit $LASTEXITCODE
