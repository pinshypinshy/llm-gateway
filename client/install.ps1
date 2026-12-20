# Set up this Windows machine's Claude Code to go through llm-gateway (design doc, chapter 10, "Client setup").
#
#   irm https://<gateway>/install.ps1 | iex        (in PowerShell)
#
# 1. Install Claude Code if it is missing, and put %USERPROFILE%\.local\bin on the user PATH. The steps are those of the
#    official installer (https://claude.ai/install.ps1), with progress shown and the faster of IPv4 and IPv6 chosen:
#    the official one shows nothing while it downloads about 300 MB, and some networks are very slow over one of them.
#    Without curl.exe (Windows 10 before 1803), it falls back to the official installer.
# 2. Ask for the key issued for this machine, and check it against the gateway.
# 3. Save the key to %USERPROFILE%\.config\llm-gateway\gateway.key.
# 4. Install the switch command (llm-gateway on|off|status|doctor|update), and ask whether to go through the
#    gateway now. Only a yes turns it on; a no leaves the current state as it is.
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

  # Where Claude Code is downloaded from. Tests point it at a local server.
  $downloads = 'https://downloads.claude.ai/claude-code-releases'
  if ($env:LLM_GATEWAY_CLAUDE_DOWNLOADS) { $downloads = $env:LLM_GATEWAY_CLAUDE_DOWNLOADS }
  $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1

  function MB([double]$Bytes) { '{0:N1}' -f ($Bytes / 1MB) }

  # Bytes per second over one address family (-4 or -6), from the first few MB of the file.
  # A failed connection gives 0; a slow one is cut off after a few seconds and still gives its speed.
  function Speed([string]$Family, [string]$From) {
    $out = & $curl.Source $Family -s -o NUL -r 0-2999999 --connect-timeout 4 --max-time 6 -w '%{speed_download}' $From
    $n = [long]0
    if ([long]::TryParse((("$out" -split '[.,]')[0]).Trim(), [ref]$n)) { return $n }
    return [long]0
  }

  # Returns $true when Claude Code was installed; on failure, says why and returns $false.
  function Install-Claude {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    if ($arch -eq 'ARM64') { $platform = 'win32-arm64' } elseif ($arch -eq 'AMD64') { $platform = 'win32-x64' } else {
      Problem 'Claude Code needs 64-bit Windows.'; return $false
    }

    Say '  Checking the latest version...'
    $version = ((& $curl.Source -fsSL --connect-timeout 10 --max-time 60 "$downloads/latest") -join '').Trim()
    if ($LASTEXITCODE -ne 0) { Problem "could not reach $downloads. Check the internet connection."; return $false }
    if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+([-+.][0-9A-Za-z.-]+)?$') { Problem 'got an unexpected answer for the latest version.'; return $false }
    $text = (& $curl.Source -fsSL --connect-timeout 10 --max-time 60 "$downloads/$version/manifest.json") -join "`n"
    if ($LASTEXITCODE -ne 0) { Problem 'could not get the list of checksums.'; return $false }
    $entry = (ConvertFrom-Json $text).platforms.$platform
    if ($null -eq $entry -or "$($entry.checksum)" -notmatch '^[0-9a-f]{64}$') { Problem "no checksum for $platform in the list."; return $false }
    $url = "$downloads/$version/$platform/claude.exe"

    Say '  Choosing the faster connection (IPv4 or IPv6)...'
    $v4 = Speed '-4' $url
    $v6 = Speed '-6' $url
    if ($v4 -eq 0 -and $v6 -eq 0) { Problem "could not download from $downloads. Check the internet connection."; return $false }
    if ($v4 -ge $v6) { $family = '-4'; $name = 'IPv4' } else { $family = '-6'; $name = 'IPv6' }
    Say "  IPv4: $(MB $v4) MB/s, IPv6: $(MB $v6) MB/s. Using $name."

    Say "  Downloading Claude Code $version ($(MB ([double]$entry.size)) MB)..."
    $dir = Join-Path $env:USERPROFILE '.claude\downloads'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $file = Join-Path $dir "claude-$version-$platform.exe"
    # --speed-limit/--speed-time: give up if it almost stops for a minute, instead of hanging with no end
    & $curl.Source $family -fL --progress-bar --retry 2 --speed-limit 1024 --speed-time 60 -o $file $url
    if ($LASTEXITCODE -ne 0) {
      Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
      Problem 'the download failed or stalled. Run this again; if it keeps failing, send the messages above to whoever manages the gateway.'
      return $false
    }
    Say '  Checking the file...'
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLower() -ne $entry.checksum) {
      Remove-Item -LiteralPath $file -Force
      Problem 'the downloaded file is damaged or not the official one (checksum mismatch). Nothing was installed. Run this again.'
      return $false
    }
    Say '  Installing...'
    # Out-Host: the installer's own messages go to the screen, not into this function's return value
    & $file install | Out-Host
    $code = $LASTEXITCODE
    Start-Sleep -Seconds 1
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    if ($code -ne 0) { Problem "Claude Code's installer failed (exit code $code). See the messages above."; return $false }
    return $true
  }

  # 1. Claude Code
  Say '[1/4] Claude Code'
  $claudeExe = Join-Path $bin 'claude.exe'
  if ((Get-Command claude -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath $claudeExe)) {
    Say '  Already installed.'
  } else {
    if ($null -ne $curl) {
      if (-not (Install-Claude)) { return }
    } else {
      # The official installer runs in its own PowerShell, so nothing it does can close this window
      Say '  Installing with the official installer. It shows nothing while it downloads about 300 MB; this can take several minutes...'
      & powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://claude.ai/install.ps1 | iex'
    }
    if (-not (Test-Path -LiteralPath $claudeExe) -and -not (Get-Command claude -ErrorAction SilentlyContinue)) {
      Problem 'Claude Code was not installed. See the messages above.'; return
    }
    Say '  Installed.'
  }

  # The installer does not change PATH. Add ~/.local/bin to the user PATH, and to this window's.
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($null -eq $userPath) { $userPath = '' }
  $parts = @($userPath.Split(';') | Where-Object { $_ -ne '' })
  if ($parts -notcontains $bin) {
    [Environment]::SetEnvironmentVariable('Path', (@($parts) + $bin) -join ';', 'User')
    Say '  Added %USERPROFILE%\.local\bin to your PATH.'
  }
  if (@($env:Path.Split(';')) -notcontains $bin) { $env:Path = "$env:Path;$bin" }

  # 2. The key. Typed characters are not shown.
  Say '[2/4] Key'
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
  Say '[3/4] Saving the key'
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
  Say '[4/4] Switch command'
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

  # `llm-gateway on` without a URL reads it from here, so keep it even when the answer is no
  [IO.File]::WriteAllText((Join-Path $conf 'url'), "$Url`n", $utf8)

  # Asked until the answer is y or n: an Enter alone does not decide (design doc, chapter 10)
  $on = $false
  while ($true) {
    $answer = Read-Host 'Go through llm-gateway now? Answer n to keep using your own Claude subscription. (y/n)'
    if ($null -eq $answer) { Problem 'no answer was given.'; return }
    $answer = $answer.Trim().ToLower()
    if ($answer -eq 'y' -or $answer -eq 'yes') { $on = $true; break }
    if ($answer -eq 'n' -or $answer -eq 'no') { break }
    Say 'Type y or n, then press Enter.'
  }
  if ($on) {
    & $cmd on $Url
    if ($LASTEXITCODE -ne 0) { Problem 'could not turn it on. See the message above.'; return }
  }

  Say ''
  if ($on) {
    Say 'Done. Open a new terminal and run: claude'
    Say 'To use your own subscription again: llm-gateway off   (and back: llm-gateway on)'
  } elseif (Test-Path -LiteralPath (Join-Path $conf 'client-state.json')) {
    Say 'Done. Nothing was switched: Claude Code still goes through llm-gateway.'
    Say 'To use your own subscription: llm-gateway off'
  } else {
    Say 'Done. Nothing was switched: Claude Code keeps using your own Claude subscription.'
    Say 'To go through llm-gateway later: llm-gateway on'
  }
}
