# Stuntman installer for Windows (PowerShell 5.1 or newer).
#
#   irm https://stuntmanhq.xyz/install.ps1 | iex
#
# What it does, and nothing else:
#   1. Uses your Node.js if it is version 20 or newer. Otherwise downloads
#      Node.js 22 from nodejs.org into %USERPROFILE%\.stuntman\node, checks its
#      SHA-256 against nodejs.org's list, and uses that copy. No admin rights.
#   2. Installs the stuntman package from npm into %USERPROFILE%\.stuntman\lib.
#   3. Writes a stuntman.cmd launcher to %USERPROFILE%\.stuntman\bin and adds
#      that folder to your user PATH.
#   4. Sets up a practice account (stuntman init --new) if you have none yet.
#
# Remove it all by deleting the node, lib and bin folders in %USERPROFILE%\.stuntman
# and taking that bin folder out of your user PATH.

function Install-Stuntman {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $Root = if ($env:STUNTMAN_INSTALL_DIR) { $env:STUNTMAN_INSTALL_DIR } else { Join-Path $env:USERPROFILE '.stuntman' }
  $Mirror = if ($env:STUNTMAN_NODE_MIRROR) { $env:STUNTMAN_NODE_MIRROR } else { 'https://nodejs.org/dist' }
  $Line = 'latest-v22.x'

  function Test-NodeOk([string]$Path) {
    try {
      $major = & $Path -p "process.versions.node.split('.')[0]" 2>$null
      return ([int]$major -ge 20)
    } catch { return $false }
  }

  Write-Host ''
  Write-Host 'Stuntman: practice mode for AI agents'
  Write-Host ''
  New-Item -ItemType Directory -Force -Path $Root | Out-Null

  # 1. Node.js
  $Node = $null
  $NpmCli = $null
  $own = Join-Path $Root 'node\node.exe'
  $sys = Get-Command node -ErrorAction SilentlyContinue
  if ($sys -and (Test-NodeOk $sys.Source)) {
    $Node = $sys.Source
    $NpmCli = Join-Path (Split-Path $Node) 'node_modules\npm\bin\npm-cli.js'
    Write-Host "Using your Node.js $(& $Node -v)"
  } elseif ((Test-Path $own) -and (Test-NodeOk $own)) {
    $Node = $own
    $NpmCli = Join-Path $Root 'node\node_modules\npm\bin\npm-cli.js'
    Write-Host "Using Stuntman's Node.js $(& $Node -v)"
  } else {
    $arch = switch ($env:PROCESSOR_ARCHITECTURE) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { $null } }
    if (-not $arch) { throw "Unsupported processor $($env:PROCESSOR_ARCHITECTURE)." }
    Write-Host "Downloading Node.js 22 for win-$arch (kept inside $Root\node)..."
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("stuntman-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
      $sums = (Invoke-WebRequest -UseBasicParsing "$Mirror/$Line/SHASUMS256.txt").Content
      if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
      $match = [regex]::Match($sums, "([0-9a-f]{64})\s+(node-v[0-9.]+-win-$arch\.zip)")
      if (-not $match.Success) { throw "No Node.js 22 download found for win-$arch." }
      $want = $match.Groups[1].Value
      $file = $match.Groups[2].Value
      $zip = Join-Path $tmp $file
      Invoke-WebRequest -UseBasicParsing "$Mirror/$Line/$file" -OutFile $zip
      $got = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
      if ($got -ne $want) { throw 'The Node.js download did not match its checksum, so it was not used.' }
      Expand-Archive -Path $zip -DestinationPath $tmp -Force
      $unpacked = Join-Path $tmp ($file -replace '\.zip$', '')
      $dest = Join-Path $Root 'node'
      if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
      Move-Item $unpacked $dest
    } finally {
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }
    $Node = $own
    $NpmCli = Join-Path $Root 'node\node_modules\npm\bin\npm-cli.js'
    if (-not (Test-NodeOk $Node)) { throw 'The downloaded Node.js does not run on this machine.' }
    Write-Host "Node.js $(& $Node -v) ready."
  }
  # npm sits next to node.exe in a normal install; version managers keep it elsewhere.
  $NpmCmd = $null
  if (-not (Test-Path $NpmCli)) {
    $NpmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if (-not $NpmCmd) { throw "npm was not found next to $Node. Reinstall Node.js 22, or remove it so the installer can use its own copy." }
  }

  # 2. The stuntman package, kept in its own folder.
  Write-Host 'Installing stuntman from npm...'
  $Lib = Join-Path $Root 'lib'
  New-Item -ItemType Directory -Force -Path $Lib | Out-Null
  $env:Path = "$(Split-Path $Node);$env:Path"
  if ($NpmCmd) {
    & $NpmCmd.Source install --prefix $Lib --no-fund --no-audit --no-update-notifier --loglevel=error 'stuntman@latest' | Out-Null
  } else {
    & $Node $NpmCli install --prefix $Lib --no-fund --no-audit --no-update-notifier --loglevel=error 'stuntman@latest' | Out-Null
  }
  if ($LASTEXITCODE -ne 0) { throw 'npm could not install stuntman.' }
  $Cli = Join-Path $Lib 'node_modules\stuntman\dist\cli.js'
  if (-not (Test-Path $Cli)) { throw "stuntman was not installed where expected ($Cli)." }

  # 3. The launcher, and the user PATH.
  $Bin = Join-Path $Root 'bin'
  New-Item -ItemType Directory -Force -Path $Bin | Out-Null
  $launcher = @"
@echo off
rem Written by the Stuntman installer.
set "STUNTMAN_NODE=$Node"
set "STUNTMAN_CLI=$Cli"
"%STUNTMAN_NODE%" "%STUNTMAN_CLI%" %*
"@
  Set-Content -Path (Join-Path $Bin 'stuntman.cmd') -Value $launcher -Encoding ASCII

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $userPath) { $userPath = '' }
  if (($userPath -split ';') -notcontains $Bin) {
    $next = if ($userPath) { "$userPath;$Bin" } else { $Bin }
    [Environment]::SetEnvironmentVariable('Path', $next, 'User')
    Write-Host "Added $Bin to your user PATH."
  }
  if (($env:Path -split ';') -notcontains $Bin) { $env:Path = "$env:Path;$Bin" }

  $version = & $Node $Cli --version
  Write-Host "stuntman $version installed."

  # 4. A practice account, if there is none yet.
  $home2 = if ($env:STUNTMAN_HOME) { $env:STUNTMAN_HOME } else { Join-Path $env:USERPROFILE '.stuntman' }
  if (-not (Test-Path (Join-Path $home2 'config.json')) -and $env:STUNTMAN_SKIP_INIT -ne '1') {
    Write-Host ''
    $env:STUNTMAN_NODE = $Node
    $env:STUNTMAN_CLI = $Cli
    & $Node $Cli init --new --eth 1
    if ($LASTEXITCODE -ne 0) { Write-Host 'Setup did not finish. Run  stuntman init --new  when you are online.' }
  }

  $nodeJson = $Node -replace '\\', '\\'
  $cliJson = $Cli -replace '\\', '\\'
  Write-Host ''
  Write-Host 'Connect your agent:'
  Write-Host "  Claude Code   claude mcp add stuntman -- `"$Node`" `"$Cli`" mcp"
  Write-Host "  Any MCP app   {`"mcpServers`":{`"stuntman`":{`"command`":`"$nodeJson`",`"args`":[`"$cliJson`",`"mcp`"]}}}"
  Write-Host '  Own RPC       stuntman rpc   (then use http://127.0.0.1:8545)'
  Write-Host ''
  Write-Host 'Open a new terminal, then run  stuntman  to see where you are.'
  Write-Host 'Docs: https://stuntmanhq.xyz/docs'
}

try {
  Install-Stuntman
} catch {
  Write-Host "stuntman install: $($_.Exception.Message)" -ForegroundColor Red
}
