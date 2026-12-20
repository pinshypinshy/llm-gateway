# Switch this Windows machine's Claude Code between going through llm-gateway and connecting directly
# (design doc, chapter 10, "Client setup"). The Windows twin of client/llm-gateway (macOS, JXA):
# both must behave the same, and test/client/switch.test.ts runs the same cases against both.
#
#   llm-gateway on [URL]   go through the gateway. URL is needed only the first time (kept in ~/.config/llm-gateway/url)
#   llm-gateway off        connect directly again
#   llm-gateway status     show which one is in effect
#   llm-gateway doctor     when something is wrong: check each step to the gateway and sum it up on one screen (no key shown)
#   llm-gateway update     replace this command with the latest version the gateway serves (the key and settings are not touched)
#
# Only the llm-gateway entries of ~/.claude/settings.json are added or removed; nothing else is touched.
# The values before `on` are kept in ~/.config/llm-gateway/client-state.json, and `off` puts them back.
#
# Written for Windows PowerShell 5.1 (built into Windows), and tested with PowerShell 7 on macOS:
# - ASCII only. 5.1 reads a .ps1 file without a BOM in the system code page.
# - No 7-only syntax (??, ternary, ConvertFrom-Json -AsHashtable).
# - Files are written as UTF-8 without a BOM through .NET (5.1's Set-Content adds a BOM).
# - ConvertTo-Json gets -Depth (the default 2 cuts deeper settings).

$ErrorActionPreference = 'Stop'
# In 5.1, extra type data on System.Array can make ConvertTo-Json write arrays as {"value":[...],"Count":n}.
Remove-TypeData System.Array -ErrorAction SilentlyContinue

# Entries written to settings.json's env while going through the gateway. $null means the URL.
$EnvEntries = [ordered]@{
  ANTHROPIC_BASE_URL = $null
  # Build the /model list from the gateway's GET /v1/models
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1'
  # Do not send experimental betas the gateway does not accept (they cost a 400 and a retry)
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1'
}
# Claude Code's web search runs on Anthropic's side and cannot work through the gateway, so deny it
$DeniedTool = 'WebSearch'

function Fail([string]$Message) {
  [Console]::Error.WriteLine("llm-gateway: $Message")
  exit 1
}

function Read-Text([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  return [IO.File]::ReadAllText($Path)
}

function Write-Text([string]$Path, [string]$Text) {
  $tmp = "$Path.tmp"
  [IO.File]::WriteAllText($tmp, $Text, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Read-JsonObject([string]$Path) {
  $text = Read-Text $Path
  if ($null -eq $text) { return $null }
  try {
    $value = ConvertFrom-Json -InputObject $text
  } catch {
    Fail "$Path is not valid JSON ($($_.Exception.Message)). Nothing was changed."
  }
  if ($value -isnot [System.Management.Automation.PSCustomObject]) { Fail "$Path is not a JSON object." }
  return $value
}

function To-Json($Value) {
  return (ConvertTo-Json -InputObject $Value -Depth 100) + "`n"
}

function Has([object]$Obj, [string]$Name) {
  return $null -ne $Obj -and $null -ne $Obj.PSObject.Properties[$Name]
}

function Is-Object($Value) {
  return $Value -is [System.Management.Automation.PSCustomObject]
}

function Set-Prop([object]$Obj, [string]$Name, $Value) {
  if (Has $Obj $Name) { $Obj.PSObject.Properties.Remove($Name) }
  $Obj | Add-Member -NotePropertyName $Name -NotePropertyValue $Value
}

function Remove-Prop([object]$Obj, [string]$Name) {
  if (Has $Obj $Name) { $Obj.PSObject.Properties.Remove($Name) }
}

function Count-Props([object]$Obj) {
  return @($Obj.PSObject.Properties).Count
}

function Restore-Prop([object]$Target, [string]$Name, $Previous) {
  if ($null -eq $Previous) { Remove-Prop $Target $Name } else { Set-Prop $Target $Name $Previous }
}

# The only .key file in ~/.config/llm-gateway/
function Find-KeyFile([string]$Dir) {
  $names = @()
  if (Test-Path -LiteralPath $Dir -PathType Container) {
    $names = @(Get-ChildItem -LiteralPath $Dir -File | Where-Object { $_.Name.EndsWith('.key') } | ForEach-Object { $_.Name })
  }
  if ($names.Count -ne 1) {
    Fail "expected exactly one .key file in $Dir, found $($names.Count). Put the key issued for this machine there."
  }
  return (Join-Path $Dir $names[0])
}

# The command Claude Code runs to get the key. The documented Windows form is a PowerShell invocation.
function Key-Helper([string]$KeyFile) {
  $quoted = $KeyFile.Replace("'", "''")
  return "powershell -NoProfile -NonInteractive -Command `"[IO.File]::ReadAllText('$quoted').Trim()`""
}

# The values before going through the gateway. Missing entries become $null.
function New-Snapshot([object]$Settings) {
  $envObj = $null
  if (Is-Object $Settings.env) { $envObj = $Settings.env }
  $envSnap = [ordered]@{}
  foreach ($name in $EnvEntries.Keys) {
    if (Has $envObj $name) { $envSnap[$name] = $envObj.$name } else { $envSnap[$name] = $null }
  }
  $deny = @()
  if ((Is-Object $Settings.permissions) -and (Has $Settings.permissions 'deny')) { $deny = @($Settings.permissions.deny) }
  $helper = $null
  if (Has $Settings 'apiKeyHelper') { $helper = $Settings.apiKeyHelper }
  return [pscustomobject][ordered]@{
    env = [pscustomobject]$envSnap
    apiKeyHelper = $helper
    deniedBefore = ($deny -contains $DeniedTool)
  }
}

function Read-Settings([string]$Path) {
  $s = Read-JsonObject $Path
  if ($null -eq $s) { return New-Object PSObject }
  return $s
}

function Invoke-On($Paths, [string]$UrlArg) {
  $url = $UrlArg
  if (-not $url) {
    $saved = Read-Text $Paths.url
    if ($null -eq $saved) { $saved = '' }
    $url = $saved.Trim()
    if ($url -eq '') { Fail 'URL is not known yet. Run: llm-gateway on https://<your gateway>' }
  }
  if ($url -notmatch '^https?://[^\s/]+(/\S*)?$') { Fail "not a URL: $url" }
  $url = $url.TrimEnd('/')
  $keyFile = Find-KeyFile $Paths.ownDir

  $settings = Read-Settings $Paths.settings
  # Already going through: keep the snapshot taken the first time, so `off` returns to the original state
  $state = Read-JsonObject $Paths.state
  if ($null -eq $state) { $state = New-Snapshot $settings }

  if (-not (Is-Object $settings.env)) { Set-Prop $settings 'env' (New-Object PSObject) }
  foreach ($name in $EnvEntries.Keys) {
    $value = $EnvEntries[$name]
    if ($null -eq $value) { $value = $url }
    Set-Prop $settings.env $name $value
  }
  Set-Prop $settings 'apiKeyHelper' (Key-Helper $keyFile)
  if (-not (Is-Object $settings.permissions)) { Set-Prop $settings 'permissions' (New-Object PSObject) }
  $deny = @()
  if ((Has $settings.permissions 'deny') -and ($settings.permissions.deny -is [array])) { $deny = @($settings.permissions.deny) }
  if ($deny -notcontains $DeniedTool) { $deny = @($deny) + $DeniedTool }
  Set-Prop $settings.permissions 'deny' ([object[]]$deny)

  New-Item -ItemType Directory -Force -Path $Paths.ownDir | Out-Null
  Write-Text $Paths.url "$url`n"
  Write-Text $Paths.state (To-Json $state)
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Paths.settings) | Out-Null
  Write-Text $Paths.settings (To-Json $settings)
  return "on: Claude Code now goes through $url (key: $keyFile).`nStart a new Claude Code session for this to take effect."
}

function Invoke-Off($Paths) {
  $state = Read-JsonObject $Paths.state
  if ($null -eq $state) { return 'off: already connecting directly.' }
  $settings = Read-Settings $Paths.settings

  if (-not (Is-Object $settings.env)) { Set-Prop $settings 'env' (New-Object PSObject) }
  foreach ($name in $EnvEntries.Keys) {
    $previous = $null
    if (Has $state.env $name) { $previous = $state.env.$name }
    Restore-Prop $settings.env $name $previous
  }
  if ((Count-Props $settings.env) -eq 0) { Remove-Prop $settings 'env' }
  Restore-Prop $settings 'apiKeyHelper' $state.apiKeyHelper
  if ((Is-Object $settings.permissions) -and (Has $settings.permissions 'deny') -and ($settings.permissions.deny -is [array]) -and -not $state.deniedBefore) {
    $rest = @($settings.permissions.deny | Where-Object { $_ -ne $DeniedTool })
    if ($rest.Count -eq 0) { Remove-Prop $settings.permissions 'deny' } else { Set-Prop $settings.permissions 'deny' ([object[]]$rest) }
    if ((Count-Props $settings.permissions) -eq 0) { Remove-Prop $settings 'permissions' }
  }

  Write-Text $Paths.settings (To-Json $settings)
  Remove-Item -LiteralPath $Paths.state -Force
  return "off: Claude Code now connects directly.`nStart a new Claude Code session for this to take effect."
}

function Invoke-Status($Paths) {
  $state = Read-JsonObject $Paths.state
  $settings = Read-Settings $Paths.settings
  if ($null -eq $state) { return 'off: connecting directly.' }
  $url = $null
  if ((Is-Object $settings.env) -and (Has $settings.env 'ANTHROPIC_BASE_URL')) { $url = $settings.env.ANTHROPIC_BASE_URL }
  if ($null -eq $url) { $url = '(ANTHROPIC_BASE_URL is missing; run llm-gateway on again)' }
  return "on: going through $url."
}

# HTTP status of a GET, or 0 when there is no answer. The key goes in a header, never on a command line.
function Get-Status([string]$Uri, [hashtable]$Headers) {
  try {
    $res = Invoke-WebRequest -UseBasicParsing -Uri $Uri -Headers $Headers -TimeoutSec 20
    return [int]$res.StatusCode
  } catch {
    $response = $_.Exception.Response
    if ($null -ne $response) { return [int]$response.StatusCode }
    return 0
  }
}

# Check each step, top to bottom. Exit code 1 when any line is NG.
# The text is the same as the macOS version (client/llm-gateway). The key itself is never shown.
function Invoke-Doctor($Paths, [string]$HomeDir) {
  $lines = New-Object System.Collections.Generic.List[string]
  $script:bad = 0
  function OK([string]$Text) { $lines.Add("OK  $Text") }
  function NG([string]$Text, [string]$Hint) { $script:bad++; $lines.Add("NG  $Text"); $lines.Add("      -> $Hint") }
  function Info([string]$Text) { $lines.Add("--  $Text") }

  # 1. Claude Code is installed and on PATH
  $bin = Join-Path (Join-Path $HomeDir '.local') 'bin'
  $claude = $null
  $found = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $found) { $claude = $found.Source }
  elseif (Test-Path -LiteralPath (Join-Path $bin 'claude.exe')) { $claude = Join-Path $bin 'claude.exe' }
  if ($null -eq $claude) { NG 'Claude Code: not found' 'run the setup command again.' }
  else {
    $version = ''
    try { $version = ((& $claude --version 2>$null) -join ' ').Trim() } catch { $version = '' }
    if ($version -eq '') { $version = 'version unknown' }
    OK "Claude Code: $claude ($version)"
  }
  # Windows names it Path; PowerShell 7 on macOS (used for tests) has PATH, and there names are case-sensitive
  $pathText = $env:Path
  if ($null -eq $pathText) { $pathText = $env:PATH }
  if ($null -eq $pathText) { $pathText = '' }
  if (@($pathText.Split([IO.Path]::PathSeparator)) -contains $bin) { OK 'PATH includes ~/.local/bin' }
  else { NG 'PATH does not include ~/.local/bin' 'open a new terminal window. If this stays, run the setup command again.' }

  # 2. No environment variable stronger than the settings
  $overriding = @(@('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL') | Where-Object { [Environment]::GetEnvironmentVariable($_) })
  if ($overriding.Count -eq 0) { OK 'No environment variables override the settings' }
  else { NG "Set in this terminal, and stronger than the settings: $($overriding -join ', ')" 'remove them from your environment variables (System Properties > Environment Variables), then open a new terminal.' }

  # 3. The switch and the key file
  $url = Read-Text $Paths.url
  if ($null -eq $url) { $url = '' }
  $url = $url.Trim()
  $names = @()
  if (Test-Path -LiteralPath $Paths.ownDir -PathType Container) {
    $names = @(Get-ChildItem -LiteralPath $Paths.ownDir -File | Where-Object { $_.Name.EndsWith('.key') } | ForEach-Object { $_.Name })
  }
  $keyFile = $null
  if ($names.Count -eq 1) { $keyFile = Join-Path $Paths.ownDir $names[0]; OK "Key file: $keyFile" }
  else { NG "Key file: expected exactly one .key file in $($Paths.ownDir), found $($names.Count)" 'run the setup command again.' }
  $state = Read-JsonObject $Paths.state
  if ($null -eq $state) { Info 'Switch: off (Claude Code connects directly). To go through the gateway: llm-gateway on' }
  else {
    $settings = Read-Settings $Paths.settings
    $base = $null
    if ((Is-Object $settings.env) -and (Has $settings.env 'ANTHROPIC_BASE_URL')) { $base = $settings.env.ANTHROPIC_BASE_URL }
    $helperOk = ($null -ne $keyFile) -and (Has $settings 'apiKeyHelper') -and ($settings.apiKeyHelper -eq (Key-Helper $keyFile))
    if ($url -ne '' -and $base -eq $url -and $helperOk) { OK "Switch: on, going through $url" }
    else { NG 'Switch: on, but the settings do not match' 'run: llm-gateway on' }
  }

  # 4. The gateway answers, and takes the key
  if ($url -eq '') { NG 'Gateway URL: not known' 'run the setup command again.' }
  else {
    $health = Get-Status "$url/healthz" @{}
    if ($health -eq 200) { OK "Gateway reachable: $url" }
    else {
      $why = "HTTP $health"
      if ($health -eq 0) { $why = 'no answer' }
      NG "Gateway not reachable: $url ($why)" 'check the internet connection. If it is fine, the gateway may be down: tell whoever manages it.'
    }
    if ($null -ne $keyFile -and $health -eq 200) {
      $key = ([IO.File]::ReadAllText($keyFile)).Trim()
      $code = Get-Status "$url/v1/models" @{ 'x-api-key' = $key }
      $key = $null
      if ($code -eq 200) { OK 'Key: accepted by the gateway' }
      elseif ($code -eq 401) { NG 'Key: not accepted by the gateway' 'the key may have been revoked or mistyped. Get a new key and run the setup command again.' }
      elseif ($code -eq 429) { NG 'Key: refused for now (too many failed attempts from this network)' 'wait about 10 minutes and try again.' }
      else { NG "Key: could not be checked (HTTP $code)" 'try again later.' }
    }
  }

  $lines.Add('')
  if ($script:bad -eq 0) { $lines.Add('Everything looks fine.') }
  else { $lines.Add('If you cannot fix an NG line, send this whole screen to whoever manages the gateway (it does not show the key).') }
  Write-Output ($lines -join "`n")
  if ($script:bad -gt 0) { exit 1 }
}

# Replace this command (the .ps1 the setup put in ~/.config/llm-gateway) with the latest version the gateway serves.
# The key and settings.json are not touched (no `on` again). A download that is not this command (an error page, say)
# replaces nothing. PowerShell reads the whole script before running it, so replacing the running file is safe.
function Invoke-Update($Paths) {
  $url = Read-Text $Paths.url
  if ($null -eq $url) { $url = '' }
  $url = $url.Trim()
  if ($url -eq '') { Fail 'the gateway URL is not known. Run the setup command again.' }
  $target = Join-Path $Paths.ownDir 'llm-gateway.ps1'
  if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { Fail "$target is not found. Run the setup command again." }
  $tmp = "$target.tmp"
  $text = $null
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$url/client/llm-gateway.ps1" -OutFile $tmp -TimeoutSec 60
    $text = Read-Text $tmp
  } catch {
    $text = $null
  }
  if ($null -eq $text -or -not $text.StartsWith("# Switch this Windows machine's Claude Code")) {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    Fail "could not download the latest version from $url. Check the connection and try again."
  }
  if ($text -eq (Read-Text $target)) {
    Remove-Item -LiteralPath $tmp -Force
    return 'update: already the latest version.'
  }
  Move-Item -LiteralPath $tmp -Destination $target -Force
  return 'update: the llm-gateway command is now the latest version.'
}

$homeDir = $env:USERPROFILE
if (-not $homeDir) { Fail 'USERPROFILE is not set.' }
$configDir = $env:CLAUDE_CONFIG_DIR
if (-not $configDir) { $configDir = Join-Path $homeDir '.claude' }
$ownDir = Join-Path (Join-Path $homeDir '.config') 'llm-gateway'
$paths = @{
  settings = Join-Path $configDir 'settings.json'
  ownDir = $ownDir
  url = Join-Path $ownDir 'url'
  state = Join-Path $ownDir 'client-state.json'
}

$command = $null
$arg = $null
if ($args.Count -ge 1) { $command = $args[0] }
if ($args.Count -ge 2) { $arg = $args[1] }
switch ($command) {
  'on' { Write-Output (Invoke-On $paths $arg) }
  'off' { Write-Output (Invoke-Off $paths) }
  'status' { Write-Output (Invoke-Status $paths) }
  'doctor' { Invoke-Doctor $paths $homeDir }
  'update' { Write-Output (Invoke-Update $paths) }
  default { Fail 'usage: llm-gateway on [URL] | off | status | doctor | update' }
}
