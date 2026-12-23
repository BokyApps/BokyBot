# BokyBot node installer for Windows (D-11), served by your Hub at /install/node.ps1.
#
#   irm https://your-hub/install/node.ps1 | iex
#   & ([scriptblock]::Create((irm https://your-hub/install/node.ps1))) -Name "My PC"
#   & ([scriptblock]::Create((irm https://your-hub/install/node.ps1))) -Uninstall
#
# It installs the node for the user who runs it, with that user's rights: no administrator
# rights needed, and what your bots do on this device they do as you. It downloads the node
# from the Hub, checks its checksum, joins the Hub (you approve it in the browser where you
# are signed in), prepares Computer Use GUI support, and runs quietly in the Windows System
# Tray with battery-safe automatic start every time you log in.
[CmdletBinding()]
param(
  # The Hub this node belongs to. The Hub fills in its own address when it serves the script.
  [string] $Hub = '__BOKY_HUB__',
  # Optional pinned GitHub Releases base URL filled in by the Hub when node binaries are decoupled.
  [string] $GitHubReleaseBase = '__BOKY_GITHUB_RELEASE_BASE__',
  # What to call this device when joining. Empty: the host name.
  [string] $Name = '',
  # Skip enabling Computer Use GUI helper during install (can be toggled later with gui-setup).
  [switch] $NoComputerUse,
  [switch] $Uninstall
)

# The download bar over the console is noise here. The error preference is deliberately not
# changed: this script usually runs inside the user's own PowerShell session.
$ProgressPreference = 'SilentlyContinue'
# Windows PowerShell 5.1 still negotiates TLS 1.0 on some machines, and the Hub speaks 1.2+.
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # An old runtime without TLS 1.2 fails the download below with a clear error.
}

$TaskName = 'BokyBotNode'
$HelperTaskName = 'BokyBotGuiHelper'
$RunRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$InstallDir = Join-Path $env:LOCALAPPDATA 'BokyBot'
$Binary = Join-Path $InstallDir 'bokybot-node.exe'
$LogFile = Join-Path (Join-Path $InstallDir 'logs') 'bokybot-node.log'
$NodeHome = Join-Path $env:APPDATA 'bokybot-node'
# Windows 8 and up have the Task Scheduler cmdlets; anything older cannot start the node by
# itself, and the script says so instead of dying on an unknown command.
$HasTasks = $null -ne (Get-Command 'Register-ScheduledTask' -ErrorAction SilentlyContinue)
$IsWindowsHost = [Environment]::OSVersion.Platform -eq 'Win32NT'
$IsElevated = $false
if ($IsWindowsHost) {
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principalCheck = New-Object Security.Principal.WindowsPrincipal($identity)
    $IsElevated = $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    $IsElevated = $false
  }
}

if (-not (Get-Command 'Set-BokyUserEnv' -CommandType Function -ErrorAction SilentlyContinue)) {
  function Set-BokyUserEnv([string] $Key, $Value) {
    if ($IsWindowsHost) {
      [Environment]::SetEnvironmentVariable($Key, $Value, 'User')
    }
  }
}

function Say([string] $Message) {
  Write-Host $Message
}

function Die([string] $Message) {
  throw "bokybot: $Message"
}

# INV-18: plain http only to this machine, as the Hub itself only hands out.
function Test-HubAddress([string] $Address) {
  if ($Address -match '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$') { return $true }
  if ($Address -match '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?$') { return $true }
  Die "the Hub address must be an https:// address, or http://localhost:<port> on the Hub's own machine"
}

# Where a download really came from: Windows PowerShell and PowerShell 7 answer this
# differently, and an https download that ends up on plain http is refused (INV-18).
function Get-FinalUri($Response) {
  $base = $Response.BaseResponse
  if ($null -eq $base) { return $null }
  if ($base.PSObject.Properties.Name -contains 'ResponseUri' -and $base.ResponseUri) {
    return $base.ResponseUri
  }
  if ($base.PSObject.Properties.Name -contains 'RequestMessage' -and $base.RequestMessage) {
    return $base.RequestMessage.RequestUri
  }
  return $null
}

function Get-Remote([string] $Url, [string] $OutFile) {
  try {
    $response = Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -PassThru -ErrorAction Stop
  } catch {
    Die "the download failed: $Url is not reachable from here ($($_.Exception.Message))"
  }
  $final = Get-FinalUri $response
  if ($Url -like 'https://*' -and $final -and $final.Scheme -ne 'https') {
    Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
    Die 'the download was redirected to plain http; refusing it'
  }
}

function Test-AllowedGitHubAssetUri([Uri] $Uri) {
  if ($null -eq $Uri) { return $false }
  if ($Uri.Scheme -ne 'https' -or -not $Uri.IsDefaultPort -or $Uri.UserInfo) { return $false }
  $h = $Uri.Host.ToLowerInvariant()
  if ($h -notin @('github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com')) {
    return $false
  }
  if ($Uri.AbsolutePath.Contains('..')) { return $false }
  return $true
}

# Downloads a GitHub Release asset with manual redirect validation so every hop stays on
# HTTPS (port 443) and GitHub's official release CDN hosts before writing bytes to disk.
function Get-GitHubAsset([string] $InitialUrl, [string] $OutFile) {
  $current = [Uri]$InitialUrl
  for ($hop = 0; $hop -le 5; $hop++) {
    if (-not (Test-AllowedGitHubAssetUri $current)) {
      throw "refused non-allowlisted GitHub asset URL: $($current.Host)"
    }
    try {
      $resp = Invoke-WebRequest -Uri $current.AbsoluteUri -OutFile $OutFile -UseBasicParsing -MaximumRedirection 0 -PassThru -ErrorAction Stop
      if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300) {
        return
      }
      throw "unexpected status $($resp.StatusCode)"
    } catch {
      $status = 0
      $loc = $null
      try {
        $webResp = $_.Exception.Response
        if ($webResp) {
          $status = [int]$webResp.StatusCode
          $loc = $webResp.Headers['Location']
          if ($loc -is [System.Array]) { $loc = $loc[0] }
        }
      } catch {}
      Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
      if ($status -in @(301, 302, 303, 307, 308) -and $loc) {
        $current = [Uri]::new($current, [string]$loc)
        continue
      }
      throw
    }
  }
  throw 'too many redirects downloading from GitHub Releases'
}

# Quotes one Win32 command-line argument safely for ProcessStartInfo.Arguments.
function Format-Win32Arg([string] $Value) {
  if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = $Value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

# Runs the GUI-subsystem bokybot-node.exe synchronously with redirected stdout/stderr so both
# Windows PowerShell 5.1 and PowerShell 7 wait for completion, stream pairing links live, and
# report the real exit code without opening any stray console window.
function Invoke-NodeCli([string] $FilePath, [string[]] $Arguments) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = (($Arguments | ForEach-Object { Format-Win32Arg $_ }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  $stderrTask = $proc.StandardError.ReadToEndAsync()
  while ($null -ne ($line = $proc.StandardOutput.ReadLine())) {
    Write-Host $line
  }
  $proc.WaitForExit()
  $stderrText = $stderrTask.GetAwaiter().GetResult()
  if ($stderrText) {
    foreach ($errLine in ($stderrText -split "`r?`n")) {
      if ($errLine) { Write-Host $errLine }
    }
  }
  return $proc.ExitCode
}

function Get-InstalledNodeProcesses([string] $BinaryPath) {
  if (-not $IsWindowsHost) { return @() }
  $target = $BinaryPath.TrimEnd('\')
  $mySession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
  $found = @()
  foreach ($p in (Get-Process -Name 'bokybot-node*' -ErrorAction SilentlyContinue)) {
    try {
      if ($p.SessionId -ne $mySession) { continue }
      if (-not $p.Path -or $p.Path.Equals($target, [System.StringComparison]::OrdinalIgnoreCase) -or ($p.ProcessName -like 'bokybot-node*')) {
        $found += $p
      }
    } catch {
      # Access denied for another user's process: ignore.
    }
  }
  return $found
}

function Stop-InstalledNode([string] $BinaryPath) {
  if ($HasTasks) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Stop-ScheduledTask -TaskName $HelperTaskName -ErrorAction SilentlyContinue
  }
  $running = Get-InstalledNodeProcesses $BinaryPath
  if ($running.Count -gt 0) {
    # Ask tray windows to close gracefully first (sends WM_CLOSE so tray icon & WS clean up).
    foreach ($p in $running) {
      try { [void]$p.CloseMainWindow() } catch {}
      try { & taskkill.exe /PID $p.Id 2>$null | Out-Null } catch {}
    }
    for ($i = 0; $i -lt 10; $i++) {
      if ((Get-InstalledNodeProcesses $BinaryPath).Count -eq 0) { return }
      Start-Sleep -Milliseconds 200
    }
    foreach ($p in (Get-InstalledNodeProcesses $BinaryPath)) {
      Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
    for ($i = 0; $i -lt 10; $i++) {
      if ((Get-InstalledNodeProcesses $BinaryPath).Count -eq 0) { break }
      Start-Sleep -Milliseconds 200
    }
  }
}

if (-not $env:LOCALAPPDATA -or -not $env:APPDATA) {
  Die 'this installer needs a normal Windows user account'
}

if ($Uninstall) {
  Stop-InstalledNode $Binary
  if ($HasTasks) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $HelperTaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
  if ($IsWindowsHost) {
    Remove-ItemProperty -Path $RunRegPath -Name $TaskName -ErrorAction SilentlyContinue
    Set-BokyUserEnv 'BOKY_GUI' $null
  }
  Remove-Item -LiteralPath $Binary -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath "$Binary.old" -Force -ErrorAction SilentlyContinue
  Get-ChildItem -LiteralPath $InstallDir -Filter '.bokybot-node.exe.update-*' -Force -ErrorAction SilentlyContinue |
    Remove-Item -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $InstallDir 'logs') -Recurse -Force -ErrorAction SilentlyContinue
  if ((Test-Path -LiteralPath $InstallDir) -and ((Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue | Measure-Object).Count -eq 0)) {
    Remove-Item -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue
  }
  Say "Removed the BokyBot node. Its key is still in ${NodeHome}: delete that folder too to"
  Say "forget this device, and revoke it on the Hub's Devices page."
  return
}

Test-HubAddress $Hub | Out-Null

# Windows on ARM reports the emulated architecture here, so the real one wins.
$arch = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
switch ($arch) {
  'AMD64' {
    $targetName = 'bokybot-node-windows-x64.exe'
    $targetLabel = 'windows-x64'
    $binUrl = "$Hub/install/bokybot-node-windows-x64.exe"
    $sumUrl = "$Hub/install/bokybot-node-windows-x64.exe.sha256"
  }
  'ARM64' {
    $targetName = 'bokybot-node-windows-arm64.exe'
    $targetLabel = 'windows-arm64'
    $binUrl = "$Hub/install/bokybot-node-windows-arm64.exe"
    $sumUrl = "$Hub/install/bokybot-node-windows-arm64.exe.sha256"
  }
  default {
    Die "no node build for this CPU ($arch); the Hub serves Windows x64 and arm64"
  }
}

function Test-SafeGitHubReleaseBase([string]$Base) {
  if (-not $Base) { return $false }
  if ($Base.Contains('..')) { return $false }
  return ($Base -match '\Ahttps://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/releases/download/[A-Za-z0-9._-]+\z')
}

function Expand-GzipFile([string]$SourceGz, [string]$DestPath) {
  $inStream = [System.IO.File]::OpenRead($SourceGz)
  try {
    $gzipStream = New-Object System.IO.Compression.GZipStream($inStream, [System.IO.Compression.CompressionMode]::Decompress)
    try {
      $outStream = [System.IO.File]::Create($DestPath)
      try {
        $gzipStream.CopyTo($outStream)
      } finally {
        $outStream.Dispose()
      }
    } finally {
      $gzipStream.Dispose()
    }
  } finally {
    $inStream.Dispose()
  }
}

$temp = Join-Path ([System.IO.Path]::GetTempPath()) ('bokybot-node-' + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp -Force -ErrorAction Stop | Out-Null

try {
  $sumFile = Join-Path $temp 'sum.txt'
  Get-Remote $sumUrl $sumFile
  $want = ((((Get-Content -LiteralPath $sumFile -Raw -ErrorAction Stop).Trim()) -split '\s+')[0]).ToLowerInvariant()
  if (-not ($want -match '^[0-9a-f]{64}$')) {
    Die "the checksum from $Hub is invalid"
  }

  $download = Join-Path $temp 'bokybot-node.exe'
  $downloaded = $false
  if (Test-SafeGitHubReleaseBase $GitHubReleaseBase) {
    $ghGzUrl = "$GitHubReleaseBase/$targetName.gz"
    $gzFile = Join-Path $temp 'bokybot-node.exe.gz'
    try {
      Say "Downloading the BokyBot node ($targetLabel) from GitHub Releases"
      Get-GitHubAsset $ghGzUrl $gzFile
      Expand-GzipFile $gzFile $download
      Remove-Item -LiteralPath $gzFile -Force -ErrorAction SilentlyContinue
      $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $download -ErrorAction Stop).Hash.ToLowerInvariant()
      if ($got -eq $want) {
        $downloaded = $true
      } else {
        Say 'GitHub Release checksum did not match Hub pin; falling back to Hub cache...'
        Remove-Item -LiteralPath $download -Force -ErrorAction SilentlyContinue
      }
    } catch {
      Remove-Item -LiteralPath $gzFile -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $download -Force -ErrorAction SilentlyContinue
      Say "GitHub Releases unreachable; falling back to $Hub..."
    }
  }

  if (-not $downloaded) {
    Say "Downloading the BokyBot node ($targetLabel) from $Hub"
    Get-Remote $binUrl $download
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $download -ErrorAction Stop).Hash.ToLowerInvariant()
    if ($want -ne $got) {
      Die 'the download is damaged (checksum mismatch); try again'
    }
  }

  New-Item -ItemType Directory -Path $InstallDir -Force -ErrorAction Stop | Out-Null
  # A running node or GUI helper keeps bokybot-node.exe open and Windows will not write over it.
  Stop-InstalledNode $Binary
  Copy-Item -LiteralPath $download -Destination $Binary -Force -ErrorAction Stop
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}

if (Test-Path -LiteralPath (Join-Path $NodeHome 'device.json')) {
  Say 'This device already joined a Hub; keeping its key.'
} else {
  Say ''
  Say 'Joining the Hub: open the link below and sign in.'
  # Run `bokybot-node.exe login --hub $Hub` synchronously with redirected output.
  $loginArgs = @('login', '--hub', $Hub)
  if ($Name) { $loginArgs += @('--name', $Name) }
  $loginCode = Invoke-NodeCli $Binary $loginArgs
  if ($loginCode -ne 0) { Die 'the node could not join the Hub' }
}

$user = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }

# Out-of-the-box Computer Use readiness: enable BOKY_GUI=on for this user and register the
# battery-safe per-user GUI helper task before starting the node so it connects immediately
# (pass -NoComputerUse to skip, or run `bokybot-node gui-setup --off` anytime).
$guiReady = $false
if ($IsWindowsHost -and -not $NoComputerUse) {
  try {
    Set-BokyUserEnv 'BOKY_GUI' 'on'
    $env:BOKY_GUI = 'on'
    if ($HasTasks) {
      $helperAction = New-ScheduledTaskAction -Execute $Binary -Argument 'gui-helper' -WorkingDirectory $InstallDir
      $helperTrigger = New-ScheduledTaskTrigger -AtLogOn -User $user
      $helperPrincipal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
      $helperSettings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -MultipleInstances IgnoreNew `
        -Priority 4
      Register-ScheduledTask `
        -TaskName $HelperTaskName `
        -Action $helperAction `
        -Trigger $helperTrigger `
        -Principal $helperPrincipal `
        -Settings $helperSettings `
        -Description 'BokyBot per-user Computer Use GUI helper.' `
        -Force -ErrorAction Stop | Out-Null
      Start-ScheduledTask -TaskName $HelperTaskName -ErrorAction Stop
      $guiReady = $true
    }
  } catch {
    Say "Note: could not register the Computer Use GUI helper automatically ($($_.Exception.Message))."
    Say "You can enable it later with: & `"$Binary`" gui-setup"
  }
}

# A scheduled task is the per-user equivalent of the systemd user unit on Linux: it starts the
# node quietly in the Windows System Tray at every logon, as this user, even on laptop battery
# power. A Windows *service* would need administrator rights and run as SYSTEM, which is more
# than a node that acts as you should have.
if (-not $HasTasks) {
  if ($IsWindowsHost) {
    if ($IsElevated) {
      Die 'refusing to launch bokybot-node directly from an elevated Administrator PowerShell without Task Scheduler (SEC-27). Re-run from a normal PowerShell window.'
    }
    try {
      New-Item -Path $RunRegPath -Force -ErrorAction Stop | Out-Null
      Set-ItemProperty -Path $RunRegPath -Name $TaskName -Value "`"$Binary`" --hub $Hub --tray" -ErrorAction Stop
      Start-Process -FilePath $Binary -ArgumentList @('--hub', $Hub, '--tray') -WorkingDirectory $InstallDir -ErrorAction Stop
      Start-Sleep -Milliseconds 1000
      if ((Get-InstalledNodeProcesses $Binary).Count -eq 0) {
        Die "the BokyBot node exited right after starting. Check $LogFile or run `"$Binary`" --foreground to inspect errors."
      }
      Say ''
      Say 'Done. BokyBot Node is running in your Windows System Tray and starts every time you log in.'
      Say "  logs:      $LogFile"
      Say "  uninstall: & ([scriptblock]::Create((irm $Hub/install/node.ps1))) -Uninstall"
      return
    } catch {
      Die "couldn't start the BokyBot node: $($_.Exception.Message)"
    }
  }
  Say 'This Windows has no Task Scheduler, so the node will not start by itself.'
  Say 'Start it by hand with this:'
  Say "  & `"$Binary`" --hub $Hub --tray"
  return
}

try {
  $action = New-ScheduledTaskAction -Execute $Binary -Argument "--hub $Hub --tray" -WorkingDirectory $InstallDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  # Battery-safe and zero-time-limit: laptops unplugged on battery ALWAYS start and stay connected.
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew `
    -Priority 4
  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description 'Connects this machine to a BokyBot Hub in the System Tray.' `
    -Force -ErrorAction Stop | Out-Null
  Remove-ItemProperty -Path $RunRegPath -Name $TaskName -ErrorAction SilentlyContinue
  Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
} catch {
  Die "couldn't register or start the scheduled task '$TaskName': $($_.Exception.Message)"
}

# Verify that the node actually reached Running state (never silently print "Done" if stuck in Queued).
$taskState = 'Unknown'
$isRunning = $false
for ($attempt = 0; $attempt -lt 16; $attempt++) {
  Start-Sleep -Milliseconds 500
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) { $taskState = [string]$task.State }
  $procs = Get-InstalledNodeProcesses $Binary
  if ($taskState -eq 'Running' -and $procs.Count -gt 0) {
    $isRunning = $true
    break
  }
  # If Task Scheduler stays stuck in Queued/Ready after 5s, launch the tray process directly
  # (only when not elevated, so we never inherit an Admin token; AtLogOn still keeps persistence).
  if ($attempt -eq 9 -and $procs.Count -eq 0 -and -not $IsElevated) {
    try {
      Start-Process -FilePath $Binary -ArgumentList @('--hub', $Hub, '--tray') -WorkingDirectory $InstallDir -ErrorAction Stop
    } catch {
      # Checked below if process never appears.
    }
  }
  if ($attempt -ge 10 -and $procs.Count -gt 0) {
    $isRunning = $true
    break
  }
}

if (-not $isRunning) {
  $lastResult = 'unknown'
  try {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction Stop
    $lastResult = ('0x{0:X}' -f ([uint32]$info.LastTaskResult))
  } catch {}
  Die "BokyBot Node did not reach Running state (task state: $taskState, last result: $lastResult). Check logs at $LogFile or run `"$Binary`" --foreground to inspect errors."
}

Say ''
Say 'Done. BokyBot Node is running in your Windows System Tray and starts every time you log in (including on battery).'
if ($guiReady) {
  Say "Computer Use GUI helper is enabled and ready (disable anytime with: & `"$Binary`" gui-setup --off)."
}
Say "  status:    & `"$Binary`" status"
Say "  logs:      $LogFile"
Say "  uninstall: & ([scriptblock]::Create((irm $Hub/install/node.ps1))) -Uninstall"
