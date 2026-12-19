# Set up this Windows machine's Claude Code to go through llm-gateway (design doc, chapter 10, "Client setup").
#
#   irm https://<gateway>/install.ps1 | iex        (in PowerShell)
#
# 1. Install Claude Code with the official installer if it is missing, and put %USERPROFILE%\.local\bin on the user PATH.
# 2. Ask for the key issued for this machine, and check it against the gateway.
# 3. Save the key to %USERPROFILE%\.config\llm-gateway\gateway.key.
# 4. Install the switch command (llm-gateway on|off|status) and turn it on.
#
# Running it again is safe: it replaces the key and the switch command, and keeps what `off` restores.
# The gateway replaces __LLM_GATEWAY_URL__ with its own URL when it serves this file.
#
# Runs inside the user's own PowerShell (through iex), so it never calls `exit` (that would close their window):
# everything is in one script block that returns on failure. ASCII only, and no PowerShell 7-only syntax,
# because Windows PowerShell 5.1 is what Windows has by default.

& {
  $ErrorActionPreference = 'Stop'
  $Url = '__LLM_GATEWAY_URL__'

  function Say([string]$Message) { Write-Host $Message }
  function Problem([string]$Message) { Write-Host "llm-gateway setup: $Message" -ForegroundColor Red }

  if ($env:OS -ne 'Windows_NT') { Problem 'this script is for Windows. On macOS, use: curl -fsSL <gateway>/install | sh'; return }
  # Windows PowerShell 5.1 may not offer TLS 1.2 by default
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $bin = Join-Path $env:USERPROFILE '.local\bin'
  $conf = Join-Path $env:USERPROFILE '.config\llm-gateway'
  $keyFile = Join-Path $conf 'gateway.key'
  $utf8 = New-Object System.Text.UTF8Encoding($false)

  # 1. Claude Code. The official installer runs in its own PowerShell, so nothing it does can close this window.
  $claudeExe = Join-Path $bin 'claude.exe'
  if ((Get-Command claude -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath $claudeExe)) {
    Say 'Claude Code is already installed.'
  } else {
    Say 'Installing Claude Code with the official installer...'
    & powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://claude.ai/install.ps1 | iex'
    if (-not (Test-Path -LiteralPath $claudeExe) -and -not (Get-Command claude -ErrorAction SilentlyContinue)) {
      Problem 'Claude Code was not installed. See the messages above.'; return
    }
  }

  # The official installer does not change PATH. Add ~/.local/bin to the user PATH, and to this window's.
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($null -eq $userPath) { $userPath = '' }
  $parts = @($userPath.Split(';') | Where-Object { $_ -ne '' })
  if ($parts -notcontains $bin) {
    [Environment]::SetEnvironmentVariable('Path', (@($parts) + $bin) -join ';', 'User')
    Say 'Added %USERPROFILE%\.local\bin to your PATH.'
  }
  if (@($env:Path.Split(';')) -notcontains $bin) { $env:Path = "$env:Path;$bin" }

  # 2. The key. Typed characters are not shown.
  while ($true) {
    $secure = Read-Host -AsSecureString 'Key for llm-gateway (lgw-...)'
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    $key = ($key -replace '\s', '')
    if ($key -eq '') { Problem 'no key was entered.'; return }
    if (-not $key.StartsWith('lgw-')) { Say 'That does not look like a key (it starts with lgw-). Try again.'; continue }
    $code = 0
    try {
      $res = Invoke-WebRequest -UseBasicParsing -Uri "$Url/v1/models" -Headers @{ 'x-api-key' = $key }
      $code = [int]$res.StatusCode
    } catch {
      $response = $_.Exception.Response
      if ($null -ne $response) { $code = [int]$response.StatusCode }
    }
    if ($code -eq 200) { Say 'The key works.'; break }
    if ($code -eq 401) { Say 'The gateway did not accept this key. Try again.'; continue }
    if ($code -eq 429) { Problem 'too many failed attempts. Wait a while and run this again.'; return }
    Problem "could not check the key (HTTP $code). Is $Url reachable?"; return
  }

  # 3. Save the key. Other .key files are set aside, because the switch command uses the only one there.
  New-Item -ItemType Directory -Force -Path $conf | Out-Null
  $stamp = Get-Date -Format 'yyyyMMddHHmmss'
  Get-ChildItem -LiteralPath $conf -File | Where-Object { $_.Name.EndsWith('.key') -and $_.FullName -ne $keyFile } | ForEach-Object {
    $aside = "$($_.FullName).bak-$stamp"
    Move-Item -LiteralPath $_.FullName -Destination $aside
    Say "Set aside the old key file: $aside"
  }
  [IO.File]::WriteAllText($keyFile, "$key`n", $utf8)
  $key = $null

  # 4. The switch command. The .ps1 stays out of PATH (PowerShell would pick it before the .cmd, and the default
  # execution policy blocks scripts); the .cmd in PATH starts it with -ExecutionPolicy Bypass.
  $ps1 = Join-Path $conf 'llm-gateway.ps1'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$Url/client/llm-gateway.ps1" -OutFile "$ps1.tmp"
  } catch {
    Problem "could not download the switch command ($($_.Exception.Message))."; return
  }
  Move-Item -LiteralPath "$ps1.tmp" -Destination $ps1 -Force
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  $cmd = Join-Path $bin 'llm-gateway.cmd'
  [IO.File]::WriteAllText($cmd, "@powershell -NoProfile -ExecutionPolicy Bypass -File `"%USERPROFILE%\.config\llm-gateway\llm-gateway.ps1`" %*`r`n", [Text.Encoding]::ASCII)

  & $cmd on $Url
  if ($LASTEXITCODE -ne 0) { Problem 'could not turn it on. See the message above.'; return }

  Say ''
  Say 'Done. Open a new terminal and run: claude'
  Say 'To connect directly again: llm-gateway off   (and back: llm-gateway on)'
}
