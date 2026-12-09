# BokyBot node installer for Windows (D-11), served by your Hub at /install/node.ps1.
#
#   irm https://your-hub/install/node.ps1 | iex
#   & ([scriptblock]::Create((irm https://your-hub/install/node.ps1))) -Name "My PC"
#   & ([scriptblock]::Create((irm https://your-hub/install/node.ps1))) -Uninstall
#
# It installs the node for the user who runs it, with that user's rights: no administrator
# rights needed, and what your bots do on this device they do as you. It downloads the node
# from the Hub, checks its checksum, joins the Hub (you approve it in the browser where you
# are signed in) and keeps it running: a scheduled task starts it every time you log in.
[CmdletBinding()]
param(
  # The Hub this node belongs to. The Hub fills in its own address when it serves the script.
  [string] $Hub = '__BOKY_HUB__',
  # What to call this device when joining. Empty: the host name.
  [string] $Name = '',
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
$InstallDir = Join-Path $env:LOCALAPPDATA 'BokyBot'
$Binary = Join-Path $InstallDir 'bokybot-node.exe'
$NodeHome = Join-Path $env:APPDATA 'bokybot-node'
# Windows 8 and up have the Task Scheduler cmdlets; anything older cannot start the node by
# itself, and the script says so instead of dying on an unknown command.
$HasTasks = $null -ne (Get-Command 'Register-ScheduledTask' -ErrorAction SilentlyContinue)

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
  if ($Hub -like 'https://*' -and $final -and $final.Scheme -ne 'https') {
    Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
    Die 'the download was redirected to plain http; refusing it'
  }
}

if (-not $env:LOCALAPPDATA -or -not $env:APPDATA) {
  Die 'this installer needs a normal Windows user account'
}

if ($Uninstall) {
  if ($HasTasks) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $Binary -Force -ErrorAction SilentlyContinue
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
    $targetLabel = 'windows-x64'
    $binUrl = "$Hub/install/bokybot-node-windows-x64.exe"
    $sumUrl = "$Hub/install/bokybot-node-windows-x64.exe.sha256"
  }
  'ARM64' {
    $targetLabel = 'windows-arm64'
    $binUrl = "$Hub/install/bokybot-node-windows-arm64.exe"
    $sumUrl = "$Hub/install/bokybot-node-windows-arm64.exe.sha256"
  }
  default {
    Die "no node build for this CPU ($arch); the Hub serves Windows x64 and arm64"
  }
}

$temp = Join-Path ([System.IO.Path]::GetTempPath()) ('bokybot-node-' + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp -Force -ErrorAction Stop | Out-Null

Say "Downloading the BokyBot node ($targetLabel) from $Hub"
$download = Join-Path $temp 'bokybot-node.exe'
Get-Remote $binUrl $download
$sumFile = Join-Path $temp 'sum.txt'
Get-Remote $sumUrl $sumFile
$want = (((Get-Content -LiteralPath $sumFile -Raw -ErrorAction Stop).Trim()) -split '\s+')[0]
$got = (Get-FileHash -Algorithm SHA256 -LiteralPath $download -ErrorAction Stop).Hash
if (-not $want -or $want.ToUpperInvariant() -ne $got.ToUpperInvariant()) {
  Die 'the download is damaged (checksum mismatch); try again'
}

New-Item -ItemType Directory -Path $InstallDir -Force -ErrorAction Stop | Out-Null
# A running node keeps its file open and Windows will not write over that: stop it first.
if ($HasTasks) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}
Copy-Item -LiteralPath $download -Destination $Binary -Force -ErrorAction Stop

if (Test-Path -LiteralPath (Join-Path $NodeHome 'device.json')) {
  Say 'This device already joined a Hub; keeping its key.'
} else {
  Say ''
  Say 'Joining the Hub: open the link below and sign in.'
  if ($Name) {
    & $Binary login --hub $Hub --name $Name
  } else {
    & $Binary login --hub $Hub
  }
  if ($LASTEXITCODE -ne 0) { Die 'the node could not join the Hub' }
}

# A scheduled task is the per-user equivalent of the systemd user unit on Linux: it starts the
# node at every logon, as this user, with this user's rights. A Windows *service* would need
# administrator rights and would run as the machine's SYSTEM account, which is more than a
# node that acts as you should have.
if (-not $HasTasks) {
  Say 'This Windows has no Task Scheduler, so the node will not start by itself.'
  Say "Start it by hand with this:"
  Say "  & `"$Binary`" --hub $Hub"
} else {
  try {
    $user = "$env:USERDOMAIN\$env:USERNAME"
    $action = New-ScheduledTaskAction -Execute $Binary -Argument "--hub $Hub" -WorkingDirectory $InstallDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    # No time limit: the default (three days) would stop the node every few days.
    $settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Connects this machine to a BokyBot Hub.' -Force -ErrorAction Stop | Out-Null
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
  } catch {
    Say "Couldn't register the scheduled task: $($_.Exception.Message)"
    Say 'Start the node by hand with this:'
    Say "  & `"$Binary`" --hub $Hub"
  }
}

Say ''
Say 'Done. The node runs as you and starts every time you log in.'
Say "  status:   Get-ScheduledTask -TaskName $TaskName | Get-ScheduledTaskInfo"
Say "  uninstall: & ([scriptblock]::Create((irm $Hub/install/node.ps1))) -Uninstall"
