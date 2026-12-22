param(
  [int]$Port = 0
)

$ErrorActionPreference = 'SilentlyContinue'
$srcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $srcDir
$envFile = Join-Path $rootDir '.env'
if ($Port -le 0) {
  $Port = 17890
  if (Test-Path $envFile) {
    foreach ($ln in (Get-Content $envFile)) {
      if ($ln -match '^\s*PORT\s*=\s*(\d+)\s*$') {
        $Port = [int]$Matches[1]
      }
    }
  }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Load pre-compiled shared C# Native Engine (SHA-256 cached, <30ms warm start)
$nativeBuilder = Join-Path $PSScriptRoot '..\native\Build-SkydiveNative.ps1'
if (-not (Test-Path -LiteralPath $nativeBuilder)) {
  $nativeBuilder = Join-Path $rootDir 'native\Build-SkydiveNative.ps1'
}
$dllPath = & $nativeBuilder
if (-not $dllPath -or -not (Test-Path -LiteralPath $dllPath)) {
  throw "Failed to build or locate SkydiveNative.dll via $nativeBuilder"
}
Add-Type -Path $dllPath

$dataDir = Join-Path $rootDir 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$trayPidFile = Join-Path $dataDir 'tray.pid'
$baseUrl = "http://127.0.0.1:$Port"
$startupDir = [Environment]::GetFolderPath('Startup')
$startupShortcut = Join-Path $startupDir 'SkydiveDesktopAgent-Tray.lnk'
$vbsLauncher = Join-Path $rootDir 'Start-Tray-Hidden.vbs'

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Global\SkydiveDesktopAgentTray_$Port", [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

Set-Content -Path $trayPidFile -Value $PID -Encoding ASCII

$script:serverProc = $null
$script:cachedToken = $null
$script:cachedInstanceId = $null

function Resolve-NodeBinary {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  return 'node.exe'
}

function Ensure-BackendServer {
  try {
    $req = [System.Net.HttpWebRequest]::Create("$baseUrl/health")
    $req.Timeout = 900
    $req.Proxy = $null
    $resp = $req.GetResponse()
    $resp.Close()
    return
  } catch {}
  if ($script:serverProc -and -not $script:serverProc.HasExited) { return }
  $nodeBin = Resolve-NodeBinary
  $srvScript = Join-Path $srcDir 'server.mjs'
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $nodeBin
  $psi.Arguments = "--no-warnings `"$srvScript`""
  $psi.WorkingDirectory = $rootDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  $psi.EnvironmentVariables['PORT'] = [string]$Port
  $script:serverProc = [System.Diagnostics.Process]::Start($psi)
}

function Stop-BackendServer {
  if ($script:serverProc -and -not $script:serverProc.HasExited) {
    try { $script:serverProc.Kill() } catch {}
  }
  $pidFile = Join-Path $dataDir 'server.pid'
  if (Test-Path $pidFile) {
    try {
      $spid = [int](Get-Content $pidFile | Select-Object -First 1)
      if ($spid -gt 0) { Stop-Process -Id $spid -Force -ErrorAction SilentlyContinue }
      Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    } catch {}
  }
}

function New-StatusIcon([string]$Mode) {
  $bgHex = switch ($Mode) {
    'active' { '#0F766E' }
    'warn'   { '#D97706' }
    default  { '#DC2626' }
  }
  $col = [System.Drawing.ColorTranslator]::FromHtml($bgHex)
  return [SkydiveTrayIcon]::CreateStatusIcon($col, 32)
}

function Get-ControlToken([switch]$Force) {
  if (-not $Force -and $script:cachedToken) {
    return $script:cachedToken
  }
  try {
    $req = [System.Net.HttpWebRequest]::Create("$baseUrl/")
    $req.Timeout = 2000
    $req.Proxy = $null
    $req.Method = 'GET'
    $req.Headers.Add('Origin', $baseUrl)
    $resp = $req.GetResponse()
    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    $html = $sr.ReadToEnd()
    $sr.Close(); $resp.Close()
    if ($html -match "const TOKEN = '([^']+)';") {
      $script:cachedToken = $Matches[1]
      return $script:cachedToken
    }
  } catch {}
  return $null
}

function Get-AgentStatus {
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    $token = Get-ControlToken -Force:($attempt -gt 0)
    if (-not $token) { return $null }
    try {
      $req = [System.Net.HttpWebRequest]::Create("$baseUrl/api/status")
      $req.Timeout = 1500
      $req.ReadWriteTimeout = 1500
      $req.Proxy = $null
      $req.Method = 'GET'
      $req.Headers.Add('X-Skydive-Token', $token)
      $req.Headers.Add('Origin', $baseUrl)
      $resp = $req.GetResponse()
      $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
      $raw = $sr.ReadToEnd()
      $sr.Close(); $resp.Close()
      return ($raw | ConvertFrom-Json)
    } catch {
      $script:cachedToken = $null
    }
  }
  return $null
}

function Invoke-AgentApi([string]$Path, [hashtable]$Body = @{}) {
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    $token = Get-ControlToken -Force:($attempt -gt 0)
    if (-not $token) { return $false }
    try {
      $json = ($Body | ConvertTo-Json -Depth 6 -Compress)
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
      $req = [System.Net.HttpWebRequest]::Create("$baseUrl$Path")
      $req.Method = 'POST'
      $req.Timeout = 4000
      $req.Proxy = $null
      $req.ContentType = 'application/json; charset=utf-8'
      $req.ContentLength = $bytes.Length
      $req.Headers.Add('X-Skydive-Token', $token)
      $req.Headers.Add('Origin', $baseUrl)
      $stream = $req.GetRequestStream()
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Close()
      $resp = $req.GetResponse()
      $resp.Close()
      return $true
    } catch {
      $script:cachedToken = $null
    }
  }
  return $false
}

function Set-AutoStart([bool]$Enable) {
  if ($Enable) {
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($startupShortcut)
    $sc.TargetPath = 'wscript.exe'
    $sc.Arguments = "`"$vbsLauncher`""
    $sc.WorkingDirectory = $rootDir
    $sc.Description = 'Skydive Desktop Agent (System Tray)'
    $sc.Save()
  } else {
    if (Test-Path $startupShortcut) { Remove-Item $startupShortcut -Force }
  }
}

function Get-OpenWindowsVocabularyB64 {
  try {
    $titles = [SkydiveVisionEngine]::ListVisibleWindowTitles(9)
    if (-not $titles -or $titles.Length -eq 0) { return '' }
    $joined = ($titles -join ' | ')
    if ($joined.Length -gt 400) { $joined = $joined.Substring(0, 400) }
    return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($joined))
  } catch {
    return ''
  }
}

function Get-WavDurationSec([byte[]]$WavBytes) {
  if (-not $WavBytes -or $WavBytes.Length -le 44) { return 0.4 }
  $bps = 32000.0
  try {
    $hdrBps = [BitConverter]::ToInt32($WavBytes, 28)
    if ($hdrBps -ge 8000 -and $hdrBps -le 192000) { $bps = [double]$hdrBps }
  } catch {}
  return [Math]::Round([Math]::Max(0.3, ($WavBytes.Length - 44) / $bps), 1)
}

function Test-StopAutopilotText([string]$Text) {
  $t = ([string]$Text).Trim()
  if (-not $t -or ($t -match '\bnhac\b|\bnhạc\b')) { return $false }
  return ($t -match '^(?i)(?:(?:alo|ê|ok|oke|rồi|thôi)\s*,?\s*)*(?:dừng(?:\s+lại)?|ngừng(?:\s+lại|\s+chơi|\s+thao\s+tác)?|thôi(?:\s+đi|\s+nha|\s+nhé|\s+khỏi|\s+nghỉ|\s+dừng|\s+đừng\s+(?:chơi|làm|bấm)\s+nữa)?|nghỉ(?:\s+đi|\s+nha|\s+tay|\s+chơi)?|đừng\s+(?:chơi|bấm|làm)\s+nữa|tắt\s+auto(?:pilot)?|tắt\s+chế\s+độ\s+liên\s+tục|đủ\s+rồi|stop(?:\s+playing|\s+now|\s+autopilot)?|pause|cancel|abort)(?:\s+(?:đi|nha|nhé|cho\s+tao|liền|ngay))?[\s.,!?]*$')
}

function Test-ContinuousAutopilotText([string]$Text) {
  $t = ([string]$Text).Trim()
  if (-not $t -or (Test-StopAutopilotText $t)) { return $false }
  return ($t -match '(?i)\b(?:chơi\s+(?:game|tiếp|liên\s+tục|đi|luôn|hết\s+trận|cho\s+tao|giúp\s+tao|tft|đấu\s+trường)|tự\s+(?:chơi|đánh|thao\s+tác|chạy|hoạt\s+động)|đánh\s+(?:tiếp|hết\s+trận|trận\s+này)|leo\s+rank|top\s*[1234]|đừng\s+afk|\bafk\b|liên\s+tục|treo\s+máy|canh\s+(?:màn\s+hình|trận|game|cho\s+tới)|theo\s+dõi\s+liên\s+tục|(?:làm|chạy|chơi|bấm|canh)\s+cho\s+(?:tới|đến)\s+khi|đừng\s+(?:dừng|nghỉ|ngừng)|autopilot|auto[\s-]*play|keep\s+(?:playing|going|running)|play\s+(?:the\s+game|continuously))\b')
}

Ensure-BackendServer

# ============================================================================
# Native Engines & HUD Components (SkydiveNative.dll v2.0.0)
# ============================================================================
$script:hotkeyWin    = New-Object SkydiveHotkeyWindow
$script:hotkeyWin.AttachAsGlobalUiDispatcher()
$script:visionEngine = New-Object SkydiveVisionEngine
$script:inputEngine  = New-Object SkydiveInputEngine
$script:audioEngine  = New-Object SkydiveAudioEngine
$script:hudPill      = New-Object SkydiveHudPill
$script:canvasOverlay = New-Object SkydiveCanvasOverlay

$script:hudPill.Show()
$script:canvasOverlay.Show()

$script:visionEngine.StartVideoStream(24)
[void]$script:inputEngine.StartPhysicalTakeoverHook()

$icons = @{
  active  = New-StatusIcon 'active'
  warn    = New-StatusIcon 'warn'
  offline = New-StatusIcon 'offline'
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $icons.offline
$notify.Text = 'Skydive Desktop Agent v2.0 - Starting...'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miHeader = New-Object System.Windows.Forms.ToolStripMenuItem('Skydive Agent v2.0: Starting...')
$miHeader.Enabled = $false

$miOpen = New-Object System.Windows.Forms.ToolStripMenuItem("Open Control Panel (:$Port)")
$miOpen.Font = New-Object System.Drawing.Font($miOpen.Font, [System.Drawing.FontStyle]::Bold)
$miOpen.Add_Click({ Start-Process "$baseUrl/" })

# ============================================================================
# Runtime State
# ============================================================================
$script:HOTKEY_ID_MAIN = 9201
$script:hotkeyEnabled       = $true
$script:hotkeyPreset        = 'F9'
$script:voiceMode           = 'agent'
$script:voiceAutoEnter      = $false
$script:executionMode       = 'full_access'
$script:pacing              = 'standard'
$script:registeredHotkeySig = ''
$script:voiceBusy           = $false
$script:voiceTargetHwnd     = [IntPtr]::Zero
$script:voiceRecStartedAt   = [DateTime]::UtcNow

$script:agentLiveOpen          = $false
$script:agentStepBusy          = $false
$script:actionPlanRunning      = $false
$script:agentAbortRequested    = $false
$script:agentContinuous        = $false
$script:autopilotForceMode     = $false
$script:baseAutopilotGoal      = ''
$script:currentAutopilotStep   = 0
$script:consecutiveAgentErrors = 0
$script:lastSigHash64          = [uint64]0
$script:lastAppliedUnverified  = $false
$script:lastAnnotationsJson    = ''

$script:pendingHttpJob         = $null
$script:speculativeHttpJob     = $null
$script:bargeInHttpJob         = $null
$script:agentHistory           = New-Object System.Collections.Generic.List[string]
$script:recentAgentReplies     = New-Object System.Collections.Generic.List[string]
$script:agentSubgoals          = @()
$script:settleTimer            = $null
$script:miAutopilotForce       = $null
$script:pendingConfirmCtx      = $null
$script:micHealthState         = 'Healthy'

# Thread-safe marshal queue for native callbacks -> WinForms UI thread
$script:uiActionQueue = New-Object 'System.Collections.Concurrent.ConcurrentQueue[scriptblock]'

function Invoke-OnUiThread([scriptblock]$Action) {
  if ($null -eq $Action) { return }
  $script:uiActionQueue.Enqueue($Action)
  try {
    [void]$script:hotkeyWin.PostAppMessage([uint32]0x8031, [IntPtr]::Zero, [IntPtr]::Zero)
  } catch {}
}

$script:hotkeyWin.add_OnAppMessage([Action[uint32, IntPtr, IntPtr]]{
  param($msg, $wp, $lp)
  if ($msg -eq 0x8031) {
    $sb = $null
    while ($script:uiActionQueue.TryDequeue([ref]$sb)) {
      if ($null -ne $sb) {
        try { & $sb } catch {}
      }
    }
  }
})

# ============================================================================
# Helpers: Capture, Coordinate Conversion, Overlay Cues, Confirm Card
# ============================================================================
function Get-RollingAgentFrames([switch]$IncludeUiaAndCrop) {
  $snap = $script:visionEngine.ConsumePrewarmedOrCapture([bool]$IncludeUiaAndCrop, [bool]$IncludeUiaAndCrop, 120)
  $framesOut = @()
  if ($snap) {
    if ($snap.MotionDeltaDataUrl) { $framesOut += [string]$snap.MotionDeltaDataUrl }
    if ($snap.FrameDataUrl) { $framesOut += [string]$snap.FrameDataUrl }
  }
  $frameUnchanged = $false
  if ($snap -and $snap.SigHash64 -ne 0) {
    if ($script:lastSigHash64 -ne 0 -and $snap.SigHash64 -eq $script:lastSigHash64 -and $snap.DirtyW -eq 0 -and $snap.DirtyH -eq 0) {
      $frameUnchanged = $true
    }
    $script:lastSigHash64 = [uint64]$snap.SigHash64
  }
  return @{
    Frames         = $framesOut
    Latest         = $snap
    FrameUnchanged = $frameUnchanged
  }
}

function Convert-NormToScreenPoint([double]$Nx, [double]$Ny, $Focus) {
  $mx = if ($Focus) { [int]$Focus.MonitorX } else { 0 }
  $my = if ($Focus) { [int]$Focus.MonitorY } else { 0 }
  $mw = if ($Focus -and $Focus.MonitorW -gt 0) { [int]$Focus.MonitorW } else { 1920 }
  $mh = if ($Focus -and $Focus.MonitorH -gt 0) { [int]$Focus.MonitorH } else { 1080 }

  # Support both [0..1] normalized and [0..1000] normalized coordinates
  $isUnitNorm = ($Nx -ge 0.0 -and $Nx -le 1.0 -and $Ny -ge 0.0 -and $Ny -le 1.0 -and ($Nx -lt 1.0 -or $Ny -lt 1.0))
  $rx = if ($isUnitNorm) { $Nx } else { $Nx / 1000.0 }
  $ry = if ($isUnitNorm) { $Ny } else { $Ny / 1000.0 }
  $rx = [Math]::Max(0.0, [Math]::Min(1.0, $rx))
  $ry = [Math]::Max(0.0, [Math]::Min(1.0, $ry))

  return @{
    X = $mx + [int][Math]::Round($rx * [Math]::Max(1, $mw - 1))
    Y = $my + [int][Math]::Round($ry * [Math]::Max(1, $mh - 1))
  }
}

function Convert-ActionsToNativeItems($Actions, $UiMarkMap, $Focus, [ref]$SummaryOut, [ref]$PlannedWaitMs, [ref]$HadOpen, [ref]$HadType) {
  $nativeList = New-Object 'System.Collections.Generic.List[SkydiveActionItem]'
  $summaries = New-Object 'System.Collections.Generic.List[string]'
  $actArr = @($Actions)

  for ($i = 0; $i -lt $actArr.Count; $i++) {
    $a = $actArr[$i]
    if (-not $a) { continue }
    $kind = if ($a.kind) { ([string]$a.kind).Trim().ToLowerInvariant() } else { '' }
    if ($kind -eq 'rotate_display') {
      # A missing or coerced number must never become an implicit reset to zero.
      if ($actArr.Count -ne 1 -or $a.arg -isnot [string] -or $a.arg -cnotin @('primary','secondary') -or
          ($a.num -isnot [int] -and $a.num -isnot [long]) -or $a.num -notin @(0,180)) {
        throw 'invalid_display_rotation'
      }
      $item = New-Object SkydiveActionItem
      $item.Kind = $kind
      $item.Arg = $a.arg
      $item.Num = $a.num
      $nativeList.Add($item)
      $summaries.Add("rotate_display($($item.Arg),$($item.Num))")
      continue
    }
    $argStr = if ($null -ne $a.arg) { [string]$a.arg } else { '' }
    $numVal = if ($null -ne $a.num) { [int]$a.num } else { 0 }
    $pacingVal = if ($a.pacing) { [string]$a.pacing } else { $script:pacing }
    $tsVal = if ($null -ne $a.timestampMs) { [int64]$a.timestampMs } else { [int64]0 }

    $pt = $null
    if ($UiMarkMap -and $numVal -gt 0 -and $UiMarkMap.ContainsKey($numVal)) {
      $mk = $UiMarkMap[$numVal]
      $pt = @{ X = [int]($mk.X + ($mk.W / 2)); Y = [int]($mk.Y + ($mk.H / 2)); Label = "#$numVal" }
    } elseif ($null -ne $a.x -or $null -ne $a.y) {
      $conv = Convert-NormToScreenPoint ([double]$a.x) ([double]$a.y) $Focus
      $pt = @{ X = $conv.X; Y = $conv.Y; Label = '' }
    }

    switch ($kind) {
      { $_ -eq 'click_id' -or $_ -eq 'click' } {
        if ($pt) {
          $item = New-Object SkydiveActionItem
          $item.Kind = 'click'
          $item.X = $pt.X
          $item.Y = $pt.Y
          $item.Arg = 'left'
          $item.Num = 1
          $item.Pacing = $pacingVal
          $item.TimestampMs = $tsVal
          $nativeList.Add($item)
          $script:canvasOverlay.ShowClickRipple($pt.X, $pt.Y, $(if ($pt.Label) { $pt.Label } else { 'Click' }))
          $summaries.Add("click($($pt.X),$($pt.Y))")
        }
      }
      'right_click' {
        if ($pt) {
          $item = New-Object SkydiveActionItem
          $item.Kind = 'right_click'
          $item.X = $pt.X
          $item.Y = $pt.Y
          $item.Pacing = $pacingVal
          $item.TimestampMs = $tsVal
          $nativeList.Add($item)
          $script:canvasOverlay.ShowClickRipple($pt.X, $pt.Y, 'RightClick')
          $summaries.Add("right_click($($pt.X),$($pt.Y))")
        }
      }
      'double_click' {
        if ($pt) {
          $item = New-Object SkydiveActionItem
          $item.Kind = 'double_click'
          $item.X = $pt.X
          $item.Y = $pt.Y
          $item.Pacing = $pacingVal
          $item.TimestampMs = $tsVal
          $nativeList.Add($item)
          $script:canvasOverlay.ShowClickRipple($pt.X, $pt.Y, 'DblClick')
          $summaries.Add("double_click($($pt.X),$($pt.Y))")
        }
      }
      'move' {
        if ($pt) {
          $curPos = [System.Windows.Forms.Cursor]::Position
          $item = New-Object SkydiveActionItem
          $item.Kind = 'move'
          $item.X = $pt.X
          $item.Y = $pt.Y
          $item.Pacing = $pacingVal
          $item.TimestampMs = $tsVal
          $nativeList.Add($item)
          $script:canvasOverlay.ShowTargetArrow($curPos.X, $curPos.Y, $pt.X, $pt.Y)
          $summaries.Add("move($($pt.X),$($pt.Y))")
        }
      }
      'drag' {
        if ($pt) {
          $toPt = Convert-NormToScreenPoint ([double]$a.toX) ([double]$a.toY) $Focus
          $item = New-Object SkydiveActionItem
          $item.Kind = 'drag'
          $item.X = $pt.X
          $item.Y = $pt.Y
          $item.ToX = $toPt.X
          $item.ToY = $toPt.Y
          $item.Pacing = $pacingVal
          $item.TimestampMs = $tsVal
          $nativeList.Add($item)
          $script:canvasOverlay.ShowTargetArrow($pt.X, $pt.Y, $toPt.X, $toPt.Y)
          $summaries.Add("drag($($pt.X),$($pt.Y)->$($toPt.X),$($toPt.Y))")
        }
      }
      'scroll' {
        $item = New-Object SkydiveActionItem
        $item.Kind = 'scroll'
        if ($pt) { $item.X = $pt.X; $item.Y = $pt.Y }
        $item.Num = if ($numVal -ne 0) { $numVal } else { -5 }
        $item.Pacing = $pacingVal
        $item.TimestampMs = $tsVal
        $nativeList.Add($item)
        $summaries.Add("scroll($($item.Num))")
      }
      { $_ -eq 'type' -or $_ -eq 'type_enter' } {
        $HadType.Value = $true
        if ($UiMarkMap -and $numVal -gt 0 -and $UiMarkMap.ContainsKey($numVal) -and $pt) {
          $clickFocus = New-Object SkydiveActionItem
          $clickFocus.Kind = 'click'
          $clickFocus.X = $pt.X
          $clickFocus.Y = $pt.Y
          $clickFocus.Arg = 'left'
          $clickFocus.Num = 1
          $clickFocus.Pacing = $pacingVal
          $nativeList.Add($clickFocus)
          $script:canvasOverlay.ShowClickRipple($pt.X, $pt.Y, "#$numVal")
        }
        if ($argStr.Length -gt 0) {
          $tItem = New-Object SkydiveActionItem
          $tItem.Kind = 'type'
          $tItem.Arg = $argStr
          $tItem.Pacing = $pacingVal
          $nativeList.Add($tItem)
          $shortT = if ($argStr.Length -gt 24) { $argStr.Substring(0, 24) + '...' } else { $argStr }
          $summaries.Add("type('$shortT')")
        }
        if ($kind -eq 'type_enter') {
          $kItem = New-Object SkydiveActionItem
          $kItem.Kind = 'key'
          $kItem.Arg = 'enter'
          $nativeList.Add($kItem)
          $summaries.Add('key(enter)')
        }
      }
      'key' {
        $kStr = $argStr.Trim()
        if ($kStr) {
          $item = New-Object SkydiveActionItem
          $item.Kind = 'key'
          $item.Arg = $kStr
          $nativeList.Add($item)
          $summaries.Add("key($kStr)")
        }
      }
      'open' {
        $tgt = $argStr.Trim()
        if ($tgt) {
          $HadOpen.Value = $true
          $item = New-Object SkydiveActionItem
          $item.Kind = 'open'
          $item.Arg = $tgt
          $nativeList.Add($item)
          $summaries.Add("open($tgt)")
        }
      }
      'wait' {
        $maxW = if ($script:agentContinuous) { 6000 } else { 2500 }
        $defW = if ($script:agentContinuous) { 3000 } else { 250 }
        $wMs = if ($numVal -gt 0) { [Math]::Max(40, [Math]::Min($maxW, $numVal)) } else { $defW }
        $summaries.Add("wait(${wMs}ms)")
        if ($i -ge ($actArr.Count - 1) -and $wMs -ge 350) {
          if ($wMs -gt [int]$PlannedWaitMs.Value) { $PlannedWaitMs.Value = $wMs }
        } else {
          $item = New-Object SkydiveActionItem
          $item.Kind = 'wait'
          $item.Num = [Math]::Min(600, $wMs)
          $nativeList.Add($item)
        }
      }
    }
  }

  $SummaryOut.Value = ($summaries -join ', ')
  return ,$nativeList.ToArray()
}

function Apply-OverlayAnnotations($AnnotationsObj) {
  if ($null -eq $AnnotationsObj) {
    if ($script:lastAnnotationsJson -ne '') {
      $script:lastAnnotationsJson = ''
      $script:canvasOverlay.ClearAnnotations()
    }
    return
  }
  $arr = @($AnnotationsObj)
  if ($arr.Count -eq 0) {
    if ($script:lastAnnotationsJson -ne '') {
      $script:lastAnnotationsJson = ''
      $script:canvasOverlay.ClearAnnotations()
    }
    return
  }
  $json = ($arr | ConvertTo-Json -Depth 5 -Compress)
  if ($json -ne $script:lastAnnotationsJson) {
    $script:lastAnnotationsJson = $json
    $script:canvasOverlay.SetAnnotations($json)
  }
}

function Stop-SettleTimer {
  if ($script:settleTimer) {
    try { $script:settleTimer.Stop(); $script:settleTimer.Dispose() } catch {}
    $script:settleTimer = $null
  }
}

function Abort-AllHttpJobs {
  if ($null -ne $script:pendingHttpJob) {
    try { $script:pendingHttpJob.Abort() } catch {}
    $script:pendingHttpJob = $null
  }
  if ($null -ne $script:speculativeHttpJob) {
    try { $script:speculativeHttpJob.Abort() } catch {}
    $script:speculativeHttpJob = $null
  }
  if ($null -ne $script:bargeInHttpJob) {
    try { $script:bargeInHttpJob.Abort() } catch {}
    $script:bargeInHttpJob = $null
  }
}

# ============================================================================
# Native Event Bindings (Already marshaled onto UI STA thread by C# DispatchToUi)
# ============================================================================

# 1. Physical takeover / Esc / 3-clap epoch bump -> abort active HTTP jobs & notify Node
[SkydiveExecutionState]::add_OnInterrupted([Action[int64, string]]{
  param($newEpoch, $reason)
  if ($reason -eq 'server_epoch_sync') { return }
  $script:agentAbortRequested = $true
  $script:agentContinuous = $false
  $script:actionPlanRunning = $false
  $script:activeActionCtx = $null
  $script:baseAutopilotGoal = ''
  Stop-SettleTimer
  Abort-AllHttpJobs
  if ($script:hudPill.IsConfirmActive) {
    $script:hudPill.CancelConfirmCard()
  }
  $script:pendingConfirmCtx = $null
  $isTerminate = ($reason -match 'terminate|double_esc|clap')
  $script:hudPill.SetState('Idle', "Interrupted ($reason) | Epoch $newEpoch")
  [void](Invoke-AgentApi '/api/session/interrupt' @{
    reason = [string]$reason
    epoch  = [int64]$newEpoch
  })
  if ($isTerminate -and $script:agentLiveOpen) {
    Stop-LiveAgentSession "Terminated ($reason)"
  } elseif ($script:agentLiveOpen) {
    Start-LiveAgentListening "Paused ($reason) - Ready for next command"
  }
})

# 2. Physical Ctrl+Enter from LL keyboard hook -> approve active Safety Confirm Card
$script:inputEngine.add_OnPhysicalCtrlEnter([Action]{
  [void]$script:hudPill.ApproveByPhysicalKey()
})

# 3. HUD Pill Stop button -> bump epoch & stop active execution
$script:hudPill.add_OnStopClicked([Action]{
  [void][SkydiveExecutionState]::BumpEpoch('hud_stop_click')
})

# 4. TaskbarCreated broadcast -> restore tray icon after explorer.exe restart
$script:hotkeyWin.add_OnTaskbarCreated([Action]{
  [SkydiveTrayIcon]::ReattachNotifyIcon($notify)
})

# 5. Audio Engine events: OnVoiceSegmentReady, OnSpeechResumed, OnEmergencyStop, OnHealthStateChanged
$script:audioEngine.add_OnSpeechResumed([Action[string]]{
  param($reason)
  if ($null -ne $script:speculativeHttpJob) {
    try { $script:speculativeHttpJob.Abort() } catch {}
    $script:speculativeHttpJob = $null
  }
})

$script:audioEngine.add_OnEmergencyStop([Action[string]]{
  param($reason)
  [void][SkydiveExecutionState]::BumpEpoch($reason)
})

$script:audioEngine.add_OnHealthStateChanged([Action[string]]{
  param($state)
  $script:micHealthState = [string]$state
  $tip = "Skydive v2.0 | Mic: $state | Key: $($script:hotkeyPreset)"
  if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
  $notify.Text = $tip
  if ($state -ne 'Healthy' -and $script:agentLiveOpen) {
    $script:hudPill.SetStatusText("Mic $state - recovering...")
  }
  [void](Invoke-AgentApi '/api/session/health' @{
    micHealth = [string]$state
    detail    = 'wasapi'
  })
})

$script:audioEngine.add_OnVoiceSegmentReady([Action[byte[], double, bool]]{
  param($wavBytes, $sec, $isSpeculative)
  Handle-VoiceSegmentFromEngine -WavBytes $wavBytes -AudioSec $sec -IsSpeculative:$isSpeculative
})

# Report initial WASAPI/WinMM mic health to backend
[void](Invoke-AgentApi '/api/session/health' @{
  micHealth = [string]$script:audioEngine.HealthState
  detail    = 'init'
})

# ============================================================================
# Voice Pipeline & Speculative STT Handling
# ============================================================================
function Handle-VoiceSegmentFromEngine([byte[]]$WavBytes, [double]$AudioSec, [switch]$IsSpeculative) {
  if (-not $script:agentLiveOpen -or -not $WavBytes -or $WavBytes.Length -lt 1100) { return }

  $token = Get-ControlToken
  if (-not $token) { return }

  $focus = [SkydiveVisionEngine]::GetForegroundWindowMeta()
  $winB64 = Get-OpenWindowsVocabularyB64
  $epoch = [SkydiveExecutionState]::CurrentEpoch

  # Barge-in during continuous autopilot execution
  if ($script:agentContinuous -and $script:agentStepBusy) {
    if ($IsSpeculative -or $null -ne $script:bargeInHttpJob) { return }
    $bHdrs = @(
      'X-Voice-Steer', '1',
      'X-Audio-Sec', ([string][Math]::Round($AudioSec, 2)),
      'X-Window-Context-B64', $winB64,
      'X-Active-Window-Class', ([string]$focus.WindowClass),
      'X-Window-Title-B64', ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$focus.Title))),
      'X-Active-Hwnd', ([string]$focus.Hwnd.ToInt64()),
      'X-Epoch', ([string]$epoch)
    )
    $script:bargeInHttpJob = [SkydiveHttpJob]::StartPost(
      'transcribe_bargein',
      "$baseUrl/api/voice/transcribe",
      $token,
      $baseUrl,
      'audio/wav',
      'agent',
      $WavBytes,
      20000,
      $null,
      $bHdrs,
      $false
    )
    return
  }

  if ($script:agentStepBusy -or $script:actionPlanRunning -or $script:hudPill.IsConfirmActive) { return }

  if ($IsSpeculative) {
    if ($null -ne $script:speculativeHttpJob) {
      try { $script:speculativeHttpJob.Abort() } catch {}
    }
    $specHdrs = @(
      'X-Voice-Receipt', '1',
      'X-Speculative', '1',
      'X-Audio-Sec', ([string][Math]::Round($AudioSec, 2)),
      'X-Window-Context-B64', $winB64,
      'X-Active-Window-Class', ([string]$focus.WindowClass),
      'X-Window-Title-B64', ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$focus.Title))),
      'X-Active-Hwnd', ([string]$focus.Hwnd.ToInt64()),
      'X-Epoch', ([string]$epoch)
    )
    $specTag = @{ AudioSec = $AudioSec; Epoch = $epoch; Hwnd = $focus.Hwnd.ToInt64() }
    $script:speculativeHttpJob = [SkydiveHttpJob]::StartPost(
      'transcribe_speculative',
      "$baseUrl/api/voice/transcribe",
      $token,
      $baseUrl,
      'audio/wav',
      'agent',
      $WavBytes,
      20000,
      $specTag,
      $specHdrs,
      $false
    )
    $script:hudPill.SetState('Listening', 'Listening (speculative prewarm)...')
    return
  }

  # Confirmed end-of-speech segment
  $finalUtc = [DateTime]::UtcNow
  # Skip the UI tree and screenshot for completed one-step voice commands.
  $framePack = $null
  if ($null -ne $script:speculativeHttpJob) {
    $prior = $script:speculativeHttpJob
    if ($prior.Tag.Epoch -ne $epoch -or $AudioSec - $prior.Tag.AudioSec -gt 0.38 -or
        $prior.Tag.Hwnd -ne $focus.Hwnd.ToInt64() -or ($prior.Done -and $prior.StatusCode -ne 200)) {
      try { $prior.Abort() } catch {}
      $script:speculativeHttpJob = $null
    }
  }
  if ($null -ne $script:speculativeHttpJob -and -not $script:speculativeHttpJob.Aborted) {
    $specJob = $script:speculativeHttpJob
    $script:speculativeHttpJob = $null
    $specJob.Tag.FramePack = $framePack
    $specJob.Tag.Focus = $focus
    $specJob.Tag.FinalUtc = $finalUtc
    $specJob.JobKind = 'transcribe_agent_spec'
    $script:agentStepBusy = $true
    $script:voiceBusy = $true
    $script:agentAbortRequested = $false
    $script:hudPill.SetState('Thinking', 'Transcribing (speculative)...')
    $script:pendingHttpJob = $specJob
    if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
    return
  }

  $script:speculativeHttpJob = $null
  $script:agentStepBusy = $true
  $script:voiceBusy = $true
  $script:agentAbortRequested = $false
  $script:hudPill.SetState('Thinking', 'Transcribing speech...')

  $hdrs = @(
    'X-Voice-Receipt', '1',
    'X-Audio-Sec', ([string][Math]::Round($AudioSec, 2)),
    'X-Window-Context-B64', $winB64,
    'X-Active-Window-Class', ([string]$focus.WindowClass),
    'X-Window-Title-B64', ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$focus.Title))),
    'X-Active-Hwnd', ([string]$focus.Hwnd.ToInt64()),
    'X-Epoch', ([string]$epoch)
  )
  $utterTag = @{ FramePack = $framePack; Focus = $focus; FinalUtc = $finalUtc; AudioSec = $AudioSec; Epoch = $epoch }
  $script:pendingHttpJob = [SkydiveHttpJob]::StartPost(
    'transcribe_agent',
    "$baseUrl/api/voice/transcribe",
    $token,
    $baseUrl,
    'audio/wav',
    'agent',
    $WavBytes,
    25000,
    $utterTag,
    $hdrs,
    $false
  )
  if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
}

# ============================================================================
# Safety Confirm Card (TOCTOU Anti-Drift Recheck + Physical Attestation)
# ============================================================================
function Show-SafetyConfirmGate($ConfirmEvent, $StepTag) {
  $presId = if ($ConfirmEvent.presentationId) { [string]$ConfirmEvent.presentationId } else { [Guid]::NewGuid().ToString('N') }
  $reason = if ($ConfirmEvent.reason) { [string]$ConfirmEvent.reason } else { 'Destructive action requires confirmation' }
  $actObj = $ConfirmEvent.action
  $summary = $reason
  if ($actObj -and $actObj.kind) {
    $aDesc = "$($actObj.kind)"
    if ($actObj.arg) { $aDesc += " '$($actObj.arg)'" }
    $summary = "$aDesc - $reason"
  }

  # Snapshot beforeBgr + beforeHwnd right before presenting confirm card
  $beforeBgr = $null
  $bw = 0; $bh = 0; $bMonX = 0; $bMonY = 0
  $capOk = $script:visionEngine.TryGetLatestRingRawBgr([ref]$beforeBgr, [ref]$bw, [ref]$bh, [ref]$bMonX, [ref]$bMonY, 120)
  if (-not $capOk) {
    $capOk = $script:visionEngine.CaptureRawBgr([ref]$beforeBgr, [ref]$bw, [ref]$bh, [ref]$bMonX, [ref]$bMonY)
  }
  $beforeFocus = [SkydiveVisionEngine]::GetForegroundWindowMeta()
  $beforeHwnd = if ($beforeFocus) { $beforeFocus.Hwnd } else { [IntPtr]::Zero }

  $script:pendingConfirmCtx = @{
    PresentationId = $presId
    Action         = $actObj
    StepTag        = $StepTag
    BeforeBgr      = $beforeBgr
    BeforeW        = $bw
    BeforeH        = $bh
    BeforeHwnd     = $beforeHwnd
    Focus          = $beforeFocus
    Epoch          = [SkydiveExecutionState]::CurrentEpoch
  }

  $script:hudPill.ShowConfirmCard($presId, $summary, [Action[bool]]{
    param($approved)
    Complete-SafetyConfirmDecision -Approved:([bool]$approved)
  })
}

$script:activeActionCtx = $null

# Report the outcome on a worker thread without delaying the next utterance.
function Send-VoiceReceipt($Context, $Result) {
  if (-not $Context.ReceiptId) { return }
  try {
    $now = [DateTime]::UtcNow
    $token = Get-ControlToken
    if (-not $token) { return }
    $elapsed = [double]$Context.EarlyExecutionMs
    if ($Context.ExecuteUtc) { $elapsed += ($now - $Context.ExecuteUtc).TotalMilliseconds }
    $report = @{
      receiptId = [string]$Context.ReceiptId
      ok = [bool]($Result.Ok -and -not $Context.EarlyFailed -and -not $Result.Aborted -and -not $Result.AppliedUnverified -and
        $Result.ExecutedCount -gt 0 -and $Context.Epoch -eq [SkydiveExecutionState]::CurrentEpoch -and
        -not $script:agentAbortRequested -and $script:agentLiveOpen)
      executionMs = [Math]::Round($elapsed, 1)
      sinceFinalMs = $(if ($Context.FinalUtc) { [Math]::Round(($now - $Context.FinalUtc).TotalMilliseconds, 1) } else { $null })
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($report | ConvertTo-Json -Compress))
    [void][SkydiveHttpJob]::StartPost(
      'voice_receipt', "$baseUrl/api/voice/receipt", $token, $baseUrl,
      'application/json', '', $bytes, 2500, $null, $null, $false
    )
  } catch {
    # Never repeat a desktop action because timing collection failed.
  }
}

function Complete-NativeActionPlan($execRes) {
  $script:actionPlanRunning = $false
  $actCtx = $script:activeActionCtx
  $script:activeActionCtx = $null
  if (-not $actCtx -or -not $execRes) { return }

  $kind = [string]$actCtx.Kind
  if ($kind -eq 'confirm') {
    if ($execRes.AppliedUnverified) { $script:lastAppliedUnverified = $true }
    if ($execRes.Aborted -or $script:agentAbortRequested -or -not $script:agentLiveOpen) {
      if ($script:agentLiveOpen) { Start-LiveAgentListening "Stopped: $($execRes.Error)" }
      return
    }
    $stTag = $actCtx.StepTag
    $sum = [string]$actCtx.Sum
    if ($stTag) {
      $script:agentHistory.Add("B$($stTag.Step): $sum (confirmed)")
      Start-AdaptiveSettleAndNextStep -Goal ([string]$stTag.Goal) -CompletedStep ([int]$stTag.Step) -PreSnap $stTag.PreSnap -ExecSummary $sum -HadOpenAction ([bool]$actCtx.HadOpen) -HadTypeAction ([bool]$actCtx.HadType) -PlannedWaitMs ([int]$actCtx.PlannedWaitMs) -LastRoiStatus ([string]$execRes.LastRoiStatus) -AppliedUnverified ([bool]$execRes.AppliedUnverified)
    } else {
      $script:hudPill.SetState('Done', "Done: $sum")
      Start-LiveAgentListening "Executed: $sum"
    }
    return
  }

  if ($kind -eq 'early') {
    $stTag = $actCtx.StepTag
    if ($stTag) {
      if ($execRes.AppliedUnverified) { $stTag.AppliedUnverified = $true }
      if ($execRes.LastRoiStatus) { $stTag.LastRoiStatus = [string]$execRes.LastRoiStatus }
      if ($execRes.Aborted) { $stTag.EarlyAborted = $true }
      $stTag.EarlyExecutionMs += ([DateTime]::UtcNow - $actCtx.ExecuteUtc).TotalMilliseconds
      $stTag.EarlyResult = $execRes
      if (-not $execRes.Ok -or $execRes.Aborted -or $execRes.AppliedUnverified) { $stTag.EarlyFailed = $true }
    }
    return
  }

  if ($kind -eq 'instant') {
    Send-VoiceReceipt $actCtx $execRes
    if ($execRes.Aborted -or -not $execRes.Ok -or $script:agentAbortRequested -or -not $script:agentLiveOpen) {
      if ($script:agentLiveOpen) { Start-LiveAgentListening "Stopped: $($execRes.Error)" }
      return
    }
    $sum = [string]$actCtx.Sum
    if ($sum) { $script:agentHistory.Add("B1: $sum") }
    if ($execRes.AppliedUnverified) { $script:lastAppliedUnverified = $true }
    if (-not [bool]$actCtx.DoneFlag -and -not $execRes.Aborted) {
      Start-AdaptiveSettleAndNextStep -Goal ([string]$actCtx.Goal) -CompletedStep 1 -PreSnap $actCtx.PreSnap -ExecSummary $sum -HadOpenAction ([bool]$actCtx.HadOpen) -HadTypeAction ([bool]$actCtx.HadType) -PlannedWaitMs 0 -LastRoiStatus ([string]$execRes.LastRoiStatus) -AppliedUnverified ([bool]$execRes.AppliedUnverified)
      return
    }
    Update-TrayState
    $script:hudPill.SetState('Done', ([string]$actCtx.Reply))
    Start-LiveAgentListening ([string]$actCtx.Reply)
    return
  }

  if ($kind -eq 'step') {
    Send-VoiceReceipt $actCtx $execRes
    Complete-AgentStepFinal -Ctx $actCtx -ExecOk ([bool]$execRes.Ok) -AppliedUnv ([bool]$execRes.AppliedUnverified) -LastRoi ([string]$execRes.LastRoiStatus) -Aborted ([bool]$execRes.Aborted) -ErrStr ([string]$execRes.Error) -RemSumStr ([string]$actCtx.RemSum)
  }
}

function Complete-AgentStepFinal(
  $Ctx,
  [bool]$ExecOk,
  [bool]$AppliedUnv,
  [string]$LastRoi,
  [bool]$Aborted,
  [string]$ErrStr,
  [string]$RemSumStr
) {
  $allParts = New-Object 'System.Collections.Generic.List[string]'
  if ($Ctx.EarlySummaries) {
    foreach ($es in $Ctx.EarlySummaries) { $allParts.Add([string]$es) }
  }
  if ($RemSumStr) { $allParts.Add($RemSumStr) }
  $combinedSum = ($allParts -join ', ')
  $curStep = [int]$Ctx.CurStep
  $curGoal = [string]$Ctx.CurGoal
  $replyTxt = [string]$Ctx.ReplyTxt

  if ($combinedSum) {
    $script:agentHistory.Add("B${curStep}: $combinedSum")
    $maxHist = if ($script:agentContinuous) { 6 } else { 8 }
    while ($script:agentHistory.Count -gt $maxHist) { $script:agentHistory.RemoveAt(0) }
  }
  if ($replyTxt) {
    $shortRep = if ($replyTxt.Length -gt 140) { $replyTxt.Substring(0, 140) + '...' } else { $replyTxt }
    $script:recentAgentReplies.Add("Step ${curStep}: $shortRep")
    while ($script:recentAgentReplies.Count -gt 3) { $script:recentAgentReplies.RemoveAt(0) }
  }

  if ($AppliedUnv) { $script:lastAppliedUnverified = $true }
  if ($Aborted -or $script:agentAbortRequested -or -not $script:agentLiveOpen) {
    if ($script:agentLiveOpen) { Start-LiveAgentListening $(if ($ErrStr) { "Stopped: $ErrStr" } else { 'Stopped.' }) }
    return
  }

  $verifiedOk = $ExecOk -and (-not $AppliedUnv) -and ($LastRoi -ne 'inconclusive')
  $maxStepCap = if ($script:agentContinuous) { 240 } else { 6 }
  $isDone = if ([bool]$Ctx.FinishOnSuccess -and $verifiedOk -and -not $script:agentContinuous) {
    $true
  } elseif ($script:agentContinuous) {
    ([bool]$Ctx.PlanDone) -or ($curStep -ge $maxStepCap)
  } else {
    ([bool]$Ctx.PlanDone) -or ([int]$Ctx.ActsCount -eq 0) -or ($curStep -ge $maxStepCap)
  }

  if (-not $isDone) {
    Start-AdaptiveSettleAndNextStep -Goal $curGoal -CompletedStep $curStep -PreSnap $Ctx.PreSnap -ExecSummary $combinedSum -HadOpenAction ([bool]$Ctx.HadOpen) -HadTypeAction ([bool]$Ctx.HadType) -PlannedWaitMs ([int]$Ctx.PlannedWait) -LastRoiStatus $LastRoi -AppliedUnverified $AppliedUnv
  } else {
    $script:agentContinuous = $false
    $script:baseAutopilotGoal = ''
    Update-TrayState
    $finalNote = if ($replyTxt) { $replyTxt } else { "Done: $curGoal" }
    try { if ($replyTxt) { [System.Windows.Forms.Clipboard]::SetText($replyTxt) } } catch {}
    $script:hudPill.SetState('Done', $finalNote)
    Start-LiveAgentListening $finalNote
  }
}

function Complete-SafetyConfirmDecision([switch]$Approved) {
  $ctx = $script:pendingConfirmCtx
  $script:pendingConfirmCtx = $null
  if (-not $ctx) { return }

  $presId = [string]$ctx.PresentationId
  if (-not $Approved) {
    [void](Invoke-AgentApi '/api/session/confirm' @{
      presentationId   = $presId
      approved         = $false
      physicalAttested = $true
    })
    Start-LiveAgentListening 'Action cancelled by user.'
    return
  }

  # Anti-TOCTOU drift check: verify foreground HWND and pixels did not drift while awaiting approval
  $afterFocus = [SkydiveVisionEngine]::GetForegroundWindowMeta()
  $afterHwnd = if ($afterFocus) { $afterFocus.Hwnd } else { [IntPtr]::Zero }
  $afterBgr = $null
  $aw = 0; $ah = 0; $aMonX = 0; $aMonY = 0
  $afterCapOk = $script:visionEngine.CaptureRawBgr([ref]$afterBgr, [ref]$aw, [ref]$ah, [ref]$aMonX, [ref]$aMonY)

  $drifted = $false
  if ($ctx.BeforeHwnd -ne [IntPtr]::Zero -and $afterHwnd -ne $ctx.BeforeHwnd) {
    $drifted = $true
  } elseif ($ctx.BeforeBgr -and $afterCapOk -and $afterBgr -and $ctx.BeforeW -eq $aw -and $ctx.BeforeH -eq $ah) {
    $noDrift = [SkydiveVisionEngine]::RecheckNoDrift($ctx.BeforeBgr, $afterBgr, $aw, $ah, 8)
    if (-not $noDrift) { $drifted = $true }
  }

  if ($drifted) {
    [void](Invoke-AgentApi '/api/session/confirm' @{
      presentationId   = $presId
      approved         = $false
      physicalAttested = $true
      error            = 'ERR_DRIFT_CANCELLED'
    })
    $script:hudPill.SetState('Idle', 'ERR_DRIFT_CANCELLED: screen changed')
    Start-LiveAgentListening 'ERR_DRIFT_CANCELLED - Screen changed during confirm.'
    return
  }

  $accepted = Invoke-AgentApi '/api/session/confirm' @{
    presentationId   = $presId
    approved         = $true
    physicalAttested = $true
  }
  if (-not $accepted) {
    Start-LiveAgentListening 'Confirmation expired or cancelled.'
    return
  }

  # Execute the confirmed action off the UI thread
  $sumText = ''
  $pWait = 0
  $hOpen = $false
  $hType = $false
  $uiMap = if ($ctx.StepTag) { $ctx.StepTag.UiMarkMap } else { $null }
  $nativeItems = Convert-ActionsToNativeItems @($ctx.Action) $uiMap $ctx.Focus ([ref]$sumText) ([ref]$pWait) ([ref]$hOpen) ([ref]$hType)

  if ($nativeItems.Length -eq 0) {
    Start-LiveAgentListening 'Confirmed action had no executable steps.'
    return
  }

  $expectedEpoch = [SkydiveExecutionState]::CurrentEpoch
  $script:actionPlanRunning = $true
  $script:hudPill.SetState('Acting', "Executing confirmed: $sumText")

  $script:activeActionCtx = @{
    Kind          = 'confirm'
    StepTag       = $ctx.StepTag
    Sum           = $sumText
    HadOpen       = $hOpen
    HadType       = $hType
    PlannedWaitMs = $pWait
  }
  $script:inputEngine.ExecuteActionPlanAsync($nativeItems, $expectedEpoch, $script:visionEngine, [Action[SkydiveActionExecResult]]{
    param($execRes)
    Complete-NativeActionPlan $execRes
  })
}

# ============================================================================
# Adaptive Screen-Settle Gate & Next-Step Advancement
# ============================================================================
function Start-AdaptiveSettleAndNextStep(
  [string]$Goal,
  [int]$CompletedStep,
  $PreSnap,
  [string]$ExecSummary,
  [bool]$HadOpenAction,
  [bool]$HadTypeAction,
  [int]$PlannedWaitMs = 0,
  [string]$LastRoiStatus = '',
  [bool]$AppliedUnverified = $false
) {
  Stop-SettleTimer
  $minWaitMs = if ($PlannedWaitMs -gt 0) { $PlannedWaitMs } elseif ($HadOpenAction) { 420 } else { 110 }
  $maxWaitMs = if ($PlannedWaitMs -gt 0) { [Math]::Max($PlannedWaitMs + 220, 1800) } elseif ($HadOpenAction) { 2900 } else { 1600 }

  $stTimer = New-Object System.Windows.Forms.Timer
  $stTimer.Interval = 45
  $stTimer.Tag = @{
    Goal              = $Goal
    CompletedStep     = $CompletedStep
    NextStep          = ($CompletedStep + 1)
    PreHash           = $(if ($PreSnap) { [uint64]$PreSnap.SigHash64 } else { [uint64]0 })
    PreTitle          = $(if ($PreSnap -and $PreSnap.Focus) { [string]$PreSnap.Focus.Title } else { '' })
    PrevHash          = $(if ($PreSnap) { [uint64]$PreSnap.SigHash64 } else { [uint64]0 })
    StableTicks       = 0
    ChangedOnce       = $false
    StartedUtc        = [DateTime]::UtcNow
    MinWaitMs         = $minWaitMs
    MaxWaitMs         = $maxWaitMs
    PlannedWaitMs     = $PlannedWaitMs
    ExecSummary       = $ExecSummary
    HadOpen           = $HadOpenAction
    HadType           = $HadTypeAction
    LastRoiStatus     = $LastRoiStatus
    AppliedUnverified = $AppliedUnverified
  }

  $stTimer.Add_Tick({
    param($ts, $te)
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
      Stop-SettleTimer
      if ($script:agentLiveOpen) { Start-LiveAgentListening 'Stopped - Ready for next command.' }
      return
    }
    if ($null -ne $script:bargeInHttpJob -and -not $script:bargeInHttpJob.Done) {
      $script:hudPill.SetStatusText('Processing voice barge-in...')
      return
    }

    $ctx = $ts.Tag
    $elapsed = ([DateTime]::UtcNow - $ctx.StartedUtc).TotalMilliseconds
    $focusNow = [SkydiveVisionEngine]::GetForegroundWindowMeta()
    $winNow = if ($focusNow) { [string]$focusNow.Title } else { '' }

    $rawBgr = $null; $rw = 0; $rh = 0; $rmx = 0; $rmy = 0
    $curHash = $ctx.PrevHash
    if ($script:visionEngine.TryGetLatestRingRawBgr([ref]$rawBgr, [ref]$rw, [ref]$rh, [ref]$rmx, [ref]$rmy, 120)) {
      $sig = [SkydiveVisionEngine]::ComputeFrameSignature256x160($rawBgr, $rw, $rh)
      $curHash = $sig.Hash64
    }

    if ($curHash -ne $ctx.PreHash -or $winNow -ne $ctx.PreTitle) {
      $ctx.ChangedOnce = $true
    }
    if ($curHash -eq $ctx.PrevHash) {
      $ctx.StableTicks = [int]$ctx.StableTicks + 1
    } else {
      $ctx.StableTicks = 0
    }
    $ctx.PrevHash = $curHash

    $readyToAdvance = $false
    if ($elapsed -ge $ctx.MaxWaitMs) {
      $readyToAdvance = $true
    } elseif ($elapsed -ge $ctx.MinWaitMs) {
      if ([int]$ctx.PlannedWaitMs -gt 0) {
        $readyToAdvance = $true
      } elseif ($ctx.HadOpen) {
        if ($ctx.ChangedOnce -and $ctx.StableTicks -ge 2) { $readyToAdvance = $true }
      } else {
        if ($ctx.StableTicks -ge 2) { $readyToAdvance = $true }
      }
    }

    if (-not $readyToAdvance) {
      $waitSec = [Math]::Round($elapsed / 1000.0, 1).ToString('0.0')
      if ($script:agentContinuous) {
        $script:hudPill.SetStatusText("AUTOPILOT #$($ctx.CompletedStep) | Settling (${waitSec}s)")
      } else {
        $script:hudPill.SetStatusText("Settling before step $($ctx.NextStep) (${waitSec}s)...")
      }
      return
    }

    Stop-SettleTimer
    $winShort = if ($winNow.Length -gt 52) { $winNow.Substring(0, 52) + '...' } else { $winNow }
    $roiNote = if ($ctx.LastRoiStatus) { "roi=$($ctx.LastRoiStatus)" } else { "changed=$($ctx.ChangedOnce)" }
    $verifyMsg = "After step $($ctx.CompletedStep) ($($ctx.ExecSummary)): $roiNote, editable=$($focusNow.IsEditable), window='$winShort'."
    if ($ctx.AppliedUnverified) {
      $verifyMsg = "APPLIED_UNVERIFIED (do NOT retry blindly) after step $($ctx.CompletedStep) ($($ctx.ExecSummary)): post-capture verification failed."
    }

    Invoke-LiveAgentStep -Goal ([string]$ctx.Goal) -Step ([int]$ctx.NextStep) -VerificationNote $verifyMsg -AppliedUnverified:([bool]$ctx.AppliedUnverified)
  })

  $script:settleTimer = $stTimer
  $stTimer.Start()
}

# ============================================================================
# NDJSON Streaming Drain & Job Completion
# ============================================================================
function Drain-StreamingAgentJobLines($Job) {
  $tag = $Job.Tag
  $line = $null
  while ($Job.Lines.TryDequeue([ref]$line)) {
    if (-not $line) { continue }
    try {
      $ev = $line | ConvertFrom-Json
      if (-not $ev) { continue }
      if ($ev.type -eq 'overlay_annotate') {
        Apply-OverlayAnnotations $ev.annotations
      } elseif ($ev.type -eq 'confirm_required') {
        $tag.ConfirmEvent = $ev
      } elseif ($ev.type -eq 'early_action' -and $ev.action -and -not $script:agentAbortRequested -and $script:agentLiveOpen -and -not $script:actionPlanRunning) {
        $tag.PendingEarlyActions.Add($ev.action)
      } elseif ($ev.type -eq 'plan_done' -or $ev.type -eq 'plan_error') {
        $tag.FinalEvent = $ev
      }
    } catch {}
  }

  # Dispatch queued early actions off-UI-thread if no plan is currently executing
  if ($tag.PendingEarlyActions.Count -gt 0 -and -not $script:actionPlanRunning -and $null -eq $tag.ConfirmEvent -and -not $script:agentAbortRequested) {
    $batch = $tag.PendingEarlyActions.ToArray()
    $tag.PendingEarlyActions.Clear()
    $sumText = ''
    $pWait = 0
    $hOpen = $false
    $hType = $false
    $focus = if ($tag.PreSnap) { $tag.PreSnap.Focus } else { $null }
    $nativeItems = Convert-ActionsToNativeItems $batch $tag.UiMarkMap $focus ([ref]$sumText) ([ref]$pWait) ([ref]$hOpen) ([ref]$hType)
    if ($hOpen) { $tag.HadOpen = $true }
    if ($hType) { $tag.HadType = $true }
    if ($pWait -gt [int]$tag.PlannedWaitMs) { $tag.PlannedWaitMs = $pWait }
    $tag.EarlyCount = [int]$tag.EarlyCount + $batch.Count
    if ($sumText) { $tag.EarlySummaries.Add($sumText) }

    if ($nativeItems.Length -gt 0) {
      $script:actionPlanRunning = $true
      $script:hudPill.SetState('Acting', "Stream action (step $($tag.Step))...")
      $expEpoch = [SkydiveExecutionState]::CurrentEpoch
      $script:activeActionCtx = @{
        Kind    = 'early'
        ExecuteUtc = [DateTime]::UtcNow
        StepTag = $tag
      }
      $script:inputEngine.ExecuteActionPlanAsync($nativeItems, $expEpoch, $script:visionEngine, [Action[SkydiveActionExecResult]]{
        param($execRes)
        Complete-NativeActionPlan $execRes
      })
    }
  }
}

function Complete-PendingHttpJob($Job) {
  $kind = [string]$Job.JobKind
  $tag = $Job.Tag

  if ($Job.Aborted) {
    if ($script:agentLiveOpen -and -not $script:actionPlanRunning -and -not $script:hudPill.IsConfirmActive) {
      $script:agentStepBusy = $false
      $script:voiceBusy = $false
    }
    return
  }

  if ($kind -eq 'transcribe_agent' -or $kind -eq 'transcribe_agent_spec') {
    if ($null -ne $tag.Epoch -and $tag.Epoch -ne [SkydiveExecutionState]::CurrentEpoch) {
      if ($script:agentLiveOpen) { Start-LiveAgentListening '' }
      return
    }
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
      if ($script:agentLiveOpen) { Start-LiveAgentListening '' }
      return
    }
    if ($Job.StatusCode -ne 200 -or -not $Job.ResponseBytes -or $Job.ResponseBytes.Length -eq 0) {
      $script:cachedToken = $null
      $errMsg = 'STT error - check API key or Codex CLI auth.'
      if ($Job.ResponseBytes -and $Job.ResponseBytes.Length -gt 0) {
        try {
          $ej = ([System.Text.Encoding]::UTF8.GetString($Job.ResponseBytes)) | ConvertFrom-Json
          if ($ej -and $ej.error) { $errMsg = [string]$ej.error }
        } catch {}
      }
      Start-LiveAgentListening $errMsg
      return
    }

    try {
      $rawJson = [System.Text.Encoding]::UTF8.GetString($Job.ResponseBytes)
      $res = $rawJson | ConvertFrom-Json
      $txt = if ($res.text) { ([string]$res.text).Trim() } else { '' }
      $cleanCheck = ($txt -replace '[\s\.\,\!\?\-]+', '')
      if ($cleanCheck.Length -lt 2) {
        Start-LiveAgentListening ''
        return
      }

      $script:agentHistory.Clear()
      $script:recentAgentReplies.Clear()
      $script:agentSubgoals = @()
      $script:consecutiveAgentErrors = 0
      $script:lastAppliedUnverified = $false

      if (Test-StopAutopilotText $txt) {
        $script:agentContinuous = $false
        $script:baseAutopilotGoal = ''
        Start-LiveAgentListening "Stopped continuous mode: $txt"
        return
      }

      # Inline instantPlan (<3ms zero-hop execution off UI thread)
      if ($res.instantPlan -and $res.instantPlan.ok -eq $true) {
        $ip = $res.instantPlan
        if ($ip.stopAutopilot -eq $true) {
          $script:agentContinuous = $false
          $script:baseAutopilotGoal = ''
          Start-LiveAgentListening "Stopped autopilot: $txt"
          return
        }
        $ipReply = if ($ip.reply) { ([string]$ip.reply).Trim() } else { "Executed: $txt" }
        if ($ip.subgoals) { $script:agentSubgoals = @($ip.subgoals) }
        # Preserve single-action arrays when Windows PowerShell unwraps pipeline output.
        $ipActs = @(if ($ip.actions) { $ip.actions })

        if ($ip.requiresConfirm -eq $true -and $ipActs.Count -gt 0) {
          $confEv = @{
            presentationId = $ip.presentationId
            action         = $ipActs[0]
            reason         = $(if ($ip.reason) { [string]$ip.reason } else { $ipReply })
          }
          Show-SafetyConfirmGate $confEv $null
          return
        }

        if ($ipActs.Count -gt 0) {
          $sumIp = ''; $wIp = 0; $oIp = $false; $tIp = $false
          $preSnap = if ($tag -and $tag.FramePack) { $tag.FramePack.Latest } elseif ($ip.done -eq $false) { (Get-RollingAgentFrames -IncludeUiaAndCrop).Latest } else { $null }
          $focus = if ($preSnap -and $preSnap.Focus) { $preSnap.Focus } elseif ($tag.Focus) { $tag.Focus } else { [SkydiveVisionEngine]::GetForegroundWindowMeta() }
          $nativeIp = Convert-ActionsToNativeItems $ipActs $null $focus ([ref]$sumIp) ([ref]$wIp) ([ref]$oIp) ([ref]$tIp)

          $script:actionPlanRunning = $true
          $script:hudPill.SetState('Acting', "Fast-path: $txt")
          $expEpoch = [SkydiveExecutionState]::CurrentEpoch
          $script:activeActionCtx = @{
            Kind     = 'instant'
            ReceiptId = $res.receiptId
            Epoch = $expEpoch
            ExecuteUtc = [DateTime]::UtcNow
            FinalUtc = $tag.FinalUtc
            Goal     = $txt
            Reply    = $ipReply
            Sum      = $sumIp
            HadOpen  = $oIp
            HadType  = $tIp
            PreSnap  = $preSnap
            DoneFlag = ($ip.done -ne $false)
          }
          $script:inputEngine.ExecuteActionPlanAsync($nativeIp, $expEpoch, $script:visionEngine, [Action[SkydiveActionExecResult]]{
            param($execRes)
            Complete-NativeActionPlan $execRes
          })
          return
        }

        Update-TrayState
        $script:hudPill.SetState('Done', $ipReply)
        Start-LiveAgentListening $ipReply
        return
      }

      $wantAuto = ([bool]$script:autopilotForceMode) -or (Test-ContinuousAutopilotText $txt)
      $script:agentContinuous = $wantAuto
      $script:baseAutopilotGoal = if ($wantAuto) { $txt } else { '' }
      $script:currentAutopilotStep = 1
      $fromSpec = ($kind -eq 'transcribe_agent_spec')
      $audSec = if ($tag -and $tag.AudioSec) { [double]$tag.AudioSec } elseif ($res.audioSec) { [double]$res.audioSec } else { 0.0 }
      Invoke-LiveAgentStep -Goal $txt -Step 1 -InitialFramePack $tag.FramePack -FromSpeculative:$fromSpec -AudioSec $audSec -SttMs $res.timings.sttMs -FinalUtc $tag.FinalUtc
    } catch {
      Start-LiveAgentListening 'Could not parse STT response - listening...'
    }
    return
  }

  if ($kind -eq 'agent_step') {
    Drain-StreamingAgentJobLines $Job
    # Let the callback finish an early batch before processing the final plan.
    if ($script:actionPlanRunning -and $script:activeActionCtx.Kind -eq 'early') {
      $script:pendingHttpJob = $Job
      return
    }
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
      if ($script:agentLiveOpen) { Start-LiveAgentListening 'Stopped - ready for next command.' }
      return
    }
    if ($Job.StatusCode -ne 200) {
      $script:cachedToken = $null
      if ($script:agentContinuous -and $script:consecutiveAgentErrors -lt 4) {
        $script:consecutiveAgentErrors = [int]$script:consecutiveAgentErrors + 1
        Start-AdaptiveSettleAndNextStep -Goal ([string]$tag.Goal) -CompletedStep ([Math]::Max(0, [int]$tag.Step - 1)) -PreSnap $tag.PreSnap -ExecSummary 'wait(2200ms)' -HadOpenAction $false -HadTypeAction $false -PlannedWaitMs 2200
        return
      }
      $script:agentContinuous = $false
      $errDetail = 'Connection error - mic reopened.'
      if ($Job.ResponseBytes -and $Job.ResponseBytes.Length -gt 0) {
        try {
          $ej = ([System.Text.Encoding]::UTF8.GetString($Job.ResponseBytes)) | ConvertFrom-Json
          if ($ej -and $ej.error) { $errDetail = [string]$ej.error }
        } catch {}
      }
      Start-LiveAgentListening $errDetail
      return
    }

    try {
      if ($null -ne $tag.ConfirmEvent) {
        Show-SafetyConfirmGate $tag.ConfirmEvent $tag
        return
      }

      $plan = $tag.FinalEvent
      if (-not $plan -and $Job.ResponseBytes -and $Job.ResponseBytes.Length -gt 0) {
        $rawResp = ([System.Text.Encoding]::UTF8.GetString($Job.ResponseBytes)).Trim()
        $lastLine = ($rawResp -split '\r?\n' | Where-Object { $_.Trim().Length -gt 0 } | Select-Object -Last 1)
        if ($lastLine) { $plan = $lastLine | ConvertFrom-Json }
      }

      if ($plan -and $plan.staleEpoch -eq $true) {
        Start-LiveAgentListening 'Stale epoch discarded - listening.'
        return
      }

      if ($plan -and $plan.type -eq 'confirm_required') {
        Show-SafetyConfirmGate $plan $tag
        return
      }

      if ($plan -and $plan.skipped -eq $true) {
        if ($script:agentContinuous) {
          Start-AdaptiveSettleAndNextStep -Goal ([string]$tag.Goal) -CompletedStep ([int]$tag.Step) -PreSnap $tag.PreSnap -ExecSummary 'passive_skip' -HadOpenAction $false -HadTypeAction $false -PlannedWaitMs 1000
        } else {
          Start-LiveAgentListening 'Screen unchanged (passive skip).'
        }
        return
      }

      if (-not $plan -or -not $plan.ok) {
        if ($script:agentContinuous -and $script:consecutiveAgentErrors -lt 4) {
          $script:consecutiveAgentErrors = [int]$script:consecutiveAgentErrors + 1
          Start-AdaptiveSettleAndNextStep -Goal ([string]$tag.Goal) -CompletedStep ([Math]::Max(0, [int]$tag.Step - 1)) -PreSnap $tag.PreSnap -ExecSummary 'wait(2200ms)' -HadOpenAction $false -HadTypeAction $false -PlannedWaitMs 2200
          return
        }
        $script:agentContinuous = $false
        $errTxt = if ($plan -and $plan.error) { [string]$plan.error } else { 'Failed to plan next step.' }
        Start-LiveAgentListening $errTxt
        return
      }

      if ($plan.annotations) {
        Apply-OverlayAnnotations $plan.annotations
      }

      $script:consecutiveAgentErrors = 0
      if ($plan.stopAutopilot -eq $true) {
        $script:agentContinuous = $false
      } elseif ($plan.continuous -eq $true) {
        $script:agentContinuous = $true
        if (-not $script:baseAutopilotGoal) { $script:baseAutopilotGoal = [string]$tag.Goal }
      }

      $curGoal = [string]$tag.Goal
      $curStep = [int]$tag.Step
      $script:currentAutopilotStep = $curStep
      $replyTxt = if ($plan.reply) { ([string]$plan.reply).Trim() } else { '' }
      if ($plan.subgoals) { $script:agentSubgoals = @($plan.subgoals) }
      $finishOnSuccess = ($plan.finishOnSuccess -eq $true -or $plan.finish_on_success -eq $true)

      $acts = @(if ($plan.actions) { $plan.actions })
      $alreadyRan = [int]$tag.EarlyCount
      $remActs = @()
      if ($acts.Count -gt $alreadyRan) {
        for ($idx = $alreadyRan; $idx -lt $acts.Count; $idx++) {
          $remActs += $acts[$idx]
        }
      }

      $plannedWait = [int]$tag.PlannedWaitMs
      $hadOpen = [bool]$tag.HadOpen
      $hadType = [bool]$tag.HadType

      if ($remActs.Count -gt 0) {
        $remSum = ''; $rw = 0; $ro = $false; $rt = $false
        $focus = if ($tag.PreSnap) { $tag.PreSnap.Focus } else { [SkydiveVisionEngine]::GetForegroundWindowMeta() }
        $nativeRem = Convert-ActionsToNativeItems $remActs $tag.UiMarkMap $focus ([ref]$remSum) ([ref]$rw) ([ref]$ro) ([ref]$rt)
        if ($ro) { $hadOpen = $true }
        if ($rt) { $hadType = $true }
        if ($rw -gt $plannedWait) { $plannedWait = $rw }

        if ($nativeRem.Length -gt 0) {
          $script:actionPlanRunning = $true
          $stepHeader = if ($script:agentContinuous) { "AUTOPILOT #$curStep" } else { "Step $curStep" }
          $script:hudPill.SetState('Acting', "$stepHeader | $remSum")
          $expEpoch = [SkydiveExecutionState]::CurrentEpoch
          $script:activeActionCtx = @{
            Kind            = 'step'
            Epoch           = $tag.Epoch
            ReceiptId       = $plan.receiptId
            ExecuteUtc      = [DateTime]::UtcNow
            FinalUtc        = $tag.FinalUtc
            EarlyExecutionMs = $tag.EarlyExecutionMs
            EarlyFailed     = $tag.EarlyFailed
            CurStep         = $curStep
            CurGoal         = $curGoal
            ReplyTxt        = $replyTxt
            EarlySummaries  = @($tag.EarlySummaries)
            RemSum          = $remSum
            FinishOnSuccess = $finishOnSuccess
            PlanDone        = ($plan.done -eq $true)
            ActsCount       = $acts.Count
            PreSnap         = $tag.PreSnap
            HadOpen         = $hadOpen
            HadType         = $hadType
            PlannedWait     = $plannedWait
          }
          $script:inputEngine.ExecuteActionPlanAsync($nativeRem, $expEpoch, $script:visionEngine, [Action[SkydiveActionExecResult]]{
            param($execRes)
            Complete-NativeActionPlan $execRes
          })
          return
        }
      }

      if ($tag.EarlyResult -and $plan.receiptId) {
        $tag.ReceiptId = $plan.receiptId
        Send-VoiceReceipt $tag $tag.EarlyResult
      }
      $stepFinCtx = @{
        CurStep         = $curStep
        CurGoal         = $curGoal
        ReplyTxt        = $replyTxt
        EarlySummaries  = @($tag.EarlySummaries)
        FinishOnSuccess = $finishOnSuccess
        PlanDone        = ($plan.done -eq $true)
        ActsCount       = $acts.Count
        PreSnap         = $tag.PreSnap
        HadOpen         = $hadOpen
        HadType         = $hadType
        PlannedWait     = $plannedWait
      }
      Complete-AgentStepFinal -Ctx $stepFinCtx -ExecOk (-not [bool]$tag.EarlyAborted) -AppliedUnv ([bool]$tag.AppliedUnverified) -LastRoi ([string]$tag.LastRoiStatus) -Aborted ([bool]$tag.EarlyAborted) -ErrStr '' -RemSumStr ''
    } catch {
      Start-LiveAgentListening 'Could not parse step plan - listening...'
    }
    return
  }

  if ($kind -eq 'transcribe_classic') {
    $script:voiceBusy = $false
    $script:recClockTimer.Stop()
    if ($Job.StatusCode -ne 200 -or -not $Job.ResponseBytes -or $Job.ResponseBytes.Length -eq 0) {
      $script:cachedToken = $null
      $script:hudPill.SetState('Idle', 'STT error')
      return
    }
    try {
      $rawJson = [System.Text.Encoding]::UTF8.GetString($Job.ResponseBytes)
      $res = $rawJson | ConvertFrom-Json
      $txt = if ($res.text) { ([string]$res.text).Trim() } else { '' }
      if (-not $txt) {
        $script:hudPill.SetState('Idle', 'No speech detected')
        return
      }
      if ($res.mode -eq 'ask' -and $res.reply) {
        $ans = ([string]$res.reply).Trim()
        try { [System.Windows.Forms.Clipboard]::SetText($ans) } catch {}
        $script:hudPill.SetState('Done', "Answer copied: $ans")
      } else {
        if ($script:voiceTargetHwnd -ne [IntPtr]::Zero) {
          [void]$script:inputEngine.FocusAndVerifyWindow($script:voiceTargetHwnd)
        }
        $epoch = [SkydiveExecutionState]::CurrentEpoch
        [void]$script:inputEngine.SendUnicodeText($txt, $epoch)
        if ($script:voiceAutoEnter) {
          [void]$script:inputEngine.SendKeyChord('enter', $epoch)
        }
        $preview = if ($txt.Length -gt 40) { $txt.Substring(0, 40) + '...' } else { $txt }
        $script:hudPill.SetState('Done', "Typed: $preview")
      }
      Update-TrayState
    } catch {
      $script:hudPill.SetState('Idle', 'Failed to parse STT response')
    }
  }
}

# ============================================================================
# Polling Clock Timer (HTTP jobs + barge-in + classic rec clock)
# ============================================================================
$script:recClockTimer = New-Object System.Windows.Forms.Timer
$script:recClockTimer.Interval = 32
$script:recClockTimer.Add_Tick({
  # 1. Parallel voice barge-in completion during Continuous Autopilot
  if ($null -ne $script:bargeInHttpJob -and $script:bargeInHttpJob.Done) {
    $bJob = $script:bargeInHttpJob
    $script:bargeInHttpJob = $null
    if (-not $bJob.Aborted -and $script:agentLiveOpen -and $bJob.StatusCode -eq 200 -and $bJob.ResponseBytes -and $bJob.ResponseBytes.Length -gt 0) {
      try {
        $bRes = ([System.Text.Encoding]::UTF8.GetString($bJob.ResponseBytes)) | ConvertFrom-Json
        $bTxt = if ($bRes.text) { ([string]$bRes.text).Trim() } else { '' }
        $bClean = ($bTxt -replace '[\s\.\,\!\?\-]+', '')
        if ($bClean.Length -ge 2) {
          if (Test-StopAutopilotText $bTxt) {
            [void][SkydiveExecutionState]::BumpEpoch('voice_bargein_stop')
            return
          } else {
            Stop-SettleTimer
            if ($null -ne $script:pendingHttpJob) {
              try { $script:pendingHttpJob.Abort() } catch {}
              $script:pendingHttpJob = $null
            }
            $script:agentContinuous = $true
            $baseG = if ($script:baseAutopilotGoal) { $script:baseAutopilotGoal } else { $bTxt }
            if (-not $script:baseAutopilotGoal) { $script:baseAutopilotGoal = $bTxt }
            $steeredGoal = "$baseG | Latest user instruction: $bTxt"
            $script:agentHistory.Add("Voice steer: $bTxt")
            while ($script:agentHistory.Count -gt 6) { $script:agentHistory.RemoveAt(0) }
            $nextBeat = [Math]::Max(1, $script:currentAutopilotStep + 1)
            Invoke-LiveAgentStep -Goal $steeredGoal -Step $nextBeat -VerificationNote "User steered mid-autopilot: '$bTxt'"
            return
          }
        }
      } catch {}
    }
  }

  # 2. Active HTTP job streaming + completion
  if ($null -ne $script:pendingHttpJob) {
    $job = $script:pendingHttpJob
    if ($job.JobKind -eq 'agent_step' -and -not $job.Done) {
      Drain-StreamingAgentJobLines $job
    }
    if ($job.Done) {
      $script:pendingHttpJob = $null
      Complete-PendingHttpJob $job
      return
    }
    $elSec = [Math]::Round(([DateTime]::UtcNow - $job.StartedUtc).TotalSeconds, 1).ToString('0.0')
    if ($job.JobKind -eq 'transcribe_agent' -or $job.JobKind -eq 'transcribe_agent_spec') {
      $script:hudPill.SetStatusText("Transcribing (${elSec}s)...")
    } elseif ($job.JobKind -eq 'agent_step') {
      $stNum = if ($job.Tag -and $job.Tag.Step) { [int]$job.Tag.Step } else { 1 }
      $mkCnt = if ($job.Tag -and $null -ne $job.Tag.MarkCount) { [int]$job.Tag.MarkCount } else { 0 }
      if ($script:agentContinuous) {
        $script:hudPill.SetStatusText("AUTOPILOT #$stNum | Thinking (${elSec}s)")
      } else {
        $script:hudPill.SetStatusText("Step $stNum ($mkCnt UIA) | Thinking (${elSec}s)")
      }
    } elseif ($job.JobKind -eq 'transcribe_classic') {
      $script:hudPill.SetStatusText("Processing speech (${elSec}s)...")
    }
    return
  }

  # 3. Live listening status indicator
  if ($script:agentLiveOpen) {
    if ($script:agentStepBusy -or $script:actionPlanRunning -or $script:hudPill.IsConfirmActive) { return }
    $rms = [int]$script:audioEngine.CurrentRms
    $bars = if ($rms -lt 15) { 0 } else { [Math]::Max(1, [Math]::Min(6, [int][Math]::Round([Math]::Log10([double]$rms / 10.0) * 3.0))) }
    $meter = '[' + ('|' * $bars) + ('.' * (6 - $bars)) + ']'
    $devName = [string]$script:audioEngine.ActiveDeviceName
    if ($devName.Length -gt 20) { $devName = $devName.Substring(0, 20) }
    $devTag = if ($devName) { " $devName" } else { '' }
    if ($script:audioEngine.IsSpeaking) {
      $script:hudPill.SetStatusText("Hearing $meter$devTag ($($script:hotkeyPreset))")
    } else {
      $script:hudPill.SetStatusText("Listening $meter$devTag ($($script:hotkeyPreset))")
    }
    return
  }

  # 4. Classic push-to-talk mode clock
  if (-not $script:audioEngine.IsListening) {
    $script:recClockTimer.Stop()
    return
  }
  $sec = [int][Math]::Floor(([DateTime]::UtcNow - $script:voiceRecStartedAt).TotalSeconds)
  $mm = ('{0:D2}' -f [int][Math]::Floor($sec / 60))
  $ss = ('{0:D2}' -f ($sec % 60))
  $script:hudPill.SetStatusText("REC ${mm}:${ss} ($($script:voiceMode)) - Press $($script:hotkeyPreset)")
})

# ============================================================================
# Live Agent Session Lifecycle & Step Invocation
# ============================================================================
function Invoke-LiveAgentStep(
  [string]$Goal,
  [int]$Step = 1,
  $InitialFramePack = $null,
  [string]$VerificationNote = '',
  [switch]$FromSpeculative,
  [double]$AudioSec = 0.0,
  $SttMs = $null,
  $FinalUtc = $null,
  [switch]$AppliedUnverified
) {
  if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
    if ($script:agentLiveOpen) { Start-LiveAgentListening 'Stopped - ready for next command.' }
    return
  }
  $token = Get-ControlToken
  if (-not $token) {
    Start-LiveAgentListening "Cannot connect to Skydive service (:$Port)."
    return
  }

  $script:agentStepBusy = $true
  $script:voiceBusy = $true

  $pack = if ($InitialFramePack) { $InitialFramePack } else { Get-RollingAgentFrames -IncludeUiaAndCrop }
  $snap = $pack.Latest
  $focus = if ($snap -and $snap.Focus) { $snap.Focus } else { [SkydiveVisionEngine]::GetForegroundWindowMeta() }

  $uiMarkMap = @{}
  $uiMarkDtos = @()
  if ($snap -and $snap.Marks) {
    foreach ($mk in $snap.Marks) {
      $uiMarkMap[[int]$mk.Id] = $mk
      $uiMarkDtos += @{
        id         = [int]$mk.Id
        role       = [string]$mk.ControlType
        name       = [string]$mk.Name
        x          = [int]$mk.NormX
        y          = [int]$mk.NormY
        isEditable = [bool]$mk.IsEditable
      }
    }
  }

  $epoch = [SkydiveExecutionState]::CurrentEpoch
  $mkCount = $uiMarkDtos.Count
  $goalShort = if ($Goal.Length -gt 38) { $Goal.Substring(0, 38) + '...' } else { $Goal }
  $script:hudPill.SetState('Thinking', "Step $Step ($mkCount UIA): $goalShort")

  $bodyObj = @{
    goal              = $Goal
    step              = $Step
    maxSteps          = $(if ($script:agentContinuous) { 240 } else { 6 })
    continuous        = [bool]$script:agentContinuous
    fromSpeculative   = [bool]$FromSpeculative
    sttMs             = $SttMs
    voiceReceipt      = $true
    audioSec          = $AudioSec
    epoch             = [int64]$epoch
    executionMode     = [string]$script:executionMode
    pacing            = [string]$script:pacing
    appliedUnverified = ([bool]$AppliedUnverified -or [bool]$script:lastAppliedUnverified)
    screenWidth       = $(if ($snap -and $snap.RawW -gt 0) { [int]$snap.RawW } else { [int]$focus.MonitorW })
    screenHeight      = $(if ($snap -and $snap.RawH -gt 0) { [int]$snap.RawH } else { [int]$focus.MonitorH })
    activeWindowClass = [string]$focus.WindowClass
    activeWindowTitle = [string]$focus.Title
    activeHwnd        = [int64]$focus.Hwnd.ToInt64()
    isEditable        = [bool]$focus.IsEditable
    sigHash64         = $(if ($snap) { [string]$snap.SigHash64 } else { '0' })
    frameUnchanged    = [bool]$pack.FrameUnchanged
    observationId     = $(if ($snap) { [int64]$snap.ObservationId } else { [int64]0 })
    dirtyRect         = $(if ($snap) { @{ x = [int]$snap.DirtyX; y = [int]$snap.DirtyY; w = [int]$snap.DirtyW; h = [int]$snap.DirtyH } } else { $null })
    frames            = @($pack.Frames)
    focusCrop         = $(if ($snap) { [string]$snap.FocusCropDataUrl } else { '' })
    focusCropLabel    = $(if ($snap) { [string]$snap.FocusCropLabel } else { '' })
    uiMarks           = $uiMarkDtos
    subgoals          = @($script:agentSubgoals)
    verificationNote  = $VerificationNote
    history           = @($script:agentHistory)
    recentReplies     = @($script:recentAgentReplies)
  }
  $script:lastAppliedUnverified = $false

  $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes(($bodyObj | ConvertTo-Json -Depth 8 -Compress))
  $stepTag = @{
    Goal                = $Goal
    Step                = $Step
    MarkCount           = $mkCount
    PreSnap             = $snap
    UiMarkMap           = $uiMarkMap
    Epoch               = $epoch
    FinalUtc            = $FinalUtc
    EarlyExecutionMs    = 0.0
    EarlyFailed         = $false
    EarlyResult         = $null
    EarlyCount          = 0
    EarlySummaries      = (New-Object 'System.Collections.Generic.List[string]')
    PendingEarlyActions = (New-Object 'System.Collections.Generic.List[object]')
    HadOpen             = $false
    HadType             = $false
    PlannedWaitMs       = 0
    FinalEvent          = $null
    ConfirmEvent        = $null
    AppliedUnverified   = $false
    LastRoiStatus       = ''
    EarlyAborted        = $false
  }

  $script:pendingHttpJob = [SkydiveHttpJob]::StartPost(
    'agent_step',
    "$baseUrl/api/voice/agent-step?stream=1",
    $token,
    $baseUrl,
    'application/json; charset=utf-8',
    '',
    $jsonBytes,
    45000,
    $stepTag,
    $null,
    $true
  )
  if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
}

function Start-LiveAgentListening([string]$DetailBody = '') {
  if (-not $script:agentLiveOpen) { return }
  Stop-SettleTimer
  Abort-AllHttpJobs
  $script:agentContinuous = $false
  $script:baseAutopilotGoal = ''
  $script:currentAutopilotStep = 0
  $script:consecutiveAgentErrors = 0
  $script:agentStepBusy = $false
  $script:actionPlanRunning = $false
  $script:voiceBusy = $false
  $script:agentAbortRequested = $false

  if (-not $script:visionEngine.IsVideoRunning) {
    $script:visionEngine.StartVideoStream(24)
  }
  if (-not $script:audioEngine.StartListening($true)) {
    $script:agentLiveOpen = $false
    $script:hudPill.SetState('Idle', 'Failed to open microphone')
    return
  }

  $script:voiceRecStartedAt = [DateTime]::UtcNow
  $statusLine = if ($DetailBody) { $DetailBody } else { "Listening ($($script:hotkeyPreset) to send/stop)" }
  $script:hudPill.SetState('Listening', $statusLine)
  if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
  $miTrigger.Text = "Stop Live Skydive Agent ($($script:hotkeyPreset))"
}

function Stop-LiveAgentSession([string]$ReasonMsg = 'Live Skydive Agent stopped') {
  $script:agentAbortRequested = $true
  Stop-SettleTimer
  Abort-AllHttpJobs
  if ($script:hudPill.IsConfirmActive) { $script:hudPill.CancelConfirmCard() }
  $script:pendingConfirmCtx = $null
  $script:agentContinuous = $false
  $script:baseAutopilotGoal = ''
  $script:currentAutopilotStep = 0
  $script:consecutiveAgentErrors = 0
  $script:agentLiveOpen = $false
  $script:agentStepBusy = $false
  $script:actionPlanRunning = $false
  $script:voiceBusy = $false
  $script:recClockTimer.Stop()
  $script:audioEngine.StopListening()
  $script:canvasOverlay.ClearAnnotations()
  $script:lastAnnotationsJson = ''
  $miTrigger.Text = "Start Live Skydive Agent ($($script:hotkeyPreset))"
  $script:hudPill.SetState('Idle', $(if ($ReasonMsg) { $ReasonMsg } else { 'Skydive Ready' }))
}

function Start-VoiceCapture {
  if ($script:voiceMode -eq 'agent') {
    if ($script:agentLiveOpen) { return }
    $script:agentLiveOpen = $true
    $script:agentHistory.Clear()
    $script:recentAgentReplies.Clear()
    $script:agentSubgoals = @()
    $script:agentContinuous = $false
    $script:baseAutopilotGoal = ''
    $script:currentAutopilotStep = 0
    $script:consecutiveAgentErrors = 0
    Start-LiveAgentListening ''
    return
  }

  if ($script:voiceBusy -or $script:audioEngine.IsListening) { return }
  $fg = [SkydiveVisionEngine]::GetForegroundWindowMeta()
  $script:voiceTargetHwnd = if ($fg) { $fg.Hwnd } else { [IntPtr]::Zero }
  if (-not $script:audioEngine.StartListening($false)) {
    $script:hudPill.SetState('Idle', 'Failed to open microphone')
    return
  }
  $script:voiceRecStartedAt = [DateTime]::UtcNow
  $script:hudPill.SetState('Listening', "REC 00:00 ($($script:voiceMode)) - Press $($script:hotkeyPreset)")
  $script:recClockTimer.Start()
  $miTrigger.Text = 'Stop & Send Recording'
}

function Stop-VoiceCapture([bool]$Cancel = $false) {
  $script:recClockTimer.Stop()
  $miTrigger.Text = "Start Recording ($($script:hotkeyPreset))"
  $wavBytes = $script:audioEngine.FlushCurrentUtterance()
  $script:audioEngine.StopListening()

  if ($Cancel) {
    Abort-AllHttpJobs
    $script:voiceBusy = $false
    $script:hudPill.SetState('Idle', 'Recording cancelled')
    return
  }
  if (-not $wavBytes -or $wavBytes.Length -lt 1600) {
    $script:hudPill.SetState('Idle', 'Recording too short')
    return
  }
  $token = Get-ControlToken
  if (-not $token) {
    $script:hudPill.SetState('Idle', "Cannot reach backend :$Port")
    return
  }

  $script:voiceBusy = $true
  $script:hudPill.SetState('Thinking', 'Processing speech...')
  $winB64 = Get-OpenWindowsVocabularyB64
  $fg = [SkydiveVisionEngine]::GetForegroundWindowMeta()
  $hdrs = @(
    'X-Window-Context-B64', $winB64,
    'X-Active-Window-Class', ([string]$fg.WindowClass),
    'X-Window-Title-B64', ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$fg.Title))),
    'X-Active-Hwnd', ([string]$fg.Hwnd.ToInt64()),
    'X-Epoch', ([string][SkydiveExecutionState]::CurrentEpoch)
  )
  $script:pendingHttpJob = [SkydiveHttpJob]::StartPost(
    'transcribe_classic',
    "$baseUrl/api/voice/transcribe",
    $token,
    $baseUrl,
    'audio/wav',
    $script:voiceMode,
    $wavBytes,
    40000,
    $null,
    $hdrs,
    $false
  )
  $script:recClockTimer.Start()
}

function Toggle-VoiceCapture {
  if ($script:voiceMode -eq 'agent') {
    if ($script:agentLiveOpen) {
      if (-not $script:agentStepBusy -and -not $script:actionPlanRunning -and $script:audioEngine.IsSpeaking) {
        $wav = $script:audioEngine.FlushCurrentUtterance()
        if ($wav -and $wav.Length -ge 1100) {
          Handle-VoiceSegmentFromEngine -WavBytes $wav -AudioSec (Get-WavDurationSec $wav)
          return
        }
      }
      if ($script:agentStepBusy -or $script:actionPlanRunning) {
        [void][SkydiveExecutionState]::BumpEpoch('hotkey_stop')
      } else {
        Stop-LiveAgentSession
      }
    } else {
      Start-VoiceCapture
    }
    return
  }

  if ($script:voiceBusy) { return }
  if ($script:audioEngine.IsListening) {
    Stop-VoiceCapture -Cancel:$false
  } else {
    Start-VoiceCapture
  }
}

# ============================================================================
# Global Hotkey Registration (SkydiveHotkeyWindow)
# ============================================================================
function Resolve-HotkeySpec([string]$Preset) {
  switch ($Preset) {
    'Alt+Q'            { return @{ Mods = [uint32]0x4001; Vk = [uint32]0x51 } }
    'Alt+Backquote'    { return @{ Mods = [uint32]0x4001; Vk = [uint32]0xC0 } }
    'Ctrl+Shift+Space' { return @{ Mods = [uint32]0x4006; Vk = [uint32]0x20 } }
    'F9'               { return @{ Mods = [uint32]0x4000; Vk = [uint32]0x78 } }
    default            { return @{ Mods = [uint32]0x4000; Vk = [uint32]0x78 } }
  }
}

function Sync-HotkeyRegistration {
  $wantSig = if ($script:hotkeyEnabled) { "1|$($script:hotkeyPreset)" } else { '0|' }
  if ($script:registeredHotkeySig -eq $wantSig) { return }
  [void]$script:hotkeyWin.UnregisterGlobalHotKey($script:HOTKEY_ID_MAIN)
  $script:registeredHotkeySig = $wantSig
  if ($script:hotkeyEnabled) {
    $spec = Resolve-HotkeySpec $script:hotkeyPreset
    [void]$script:hotkeyWin.RegisterGlobalHotKey($script:HOTKEY_ID_MAIN, $spec.Mods, $spec.Vk)
  }
}

$script:hotkeyWin.add_OnHotKeyPressed([Action[int]]{
  param($hotkeyId)
  if ($hotkeyId -eq $script:HOTKEY_ID_MAIN) {
    Toggle-VoiceCapture
  }
})

Sync-HotkeyRegistration

# ============================================================================
# Tray Context Menu & Periodic Status Sync
# ============================================================================
$miTrigger = New-Object System.Windows.Forms.ToolStripMenuItem('Start Live Skydive Agent (F9)')
$miTrigger.Font = New-Object System.Drawing.Font($miTrigger.Font, [System.Drawing.FontStyle]::Bold)
$miTrigger.Add_Click({ Toggle-VoiceCapture })

$miModeMenu = New-Object System.Windows.Forms.ToolStripMenuItem('Voice Mode')
$miModeAgent = New-Object System.Windows.Forms.ToolStripMenuItem('Skydive Agent (UIA + 24 FPS + Autopilot)')
$miModeAgent.Checked = $true
$miModeAgent.Add_Click({ if (Invoke-AgentApi '/api/settings' @{ voiceMode = 'agent' }) { Update-TrayState } })

$miModePaste = New-Object System.Windows.Forms.ToolStripMenuItem('Dictate Paste (Type into active window)')
$miModePaste.Add_Click({
  if ($script:agentLiveOpen) { Stop-LiveAgentSession '' }
  if (Invoke-AgentApi '/api/settings' @{ voiceMode = 'paste' }) { Update-TrayState }
})

$miModeAsk = New-Object System.Windows.Forms.ToolStripMenuItem('Voice Q&A')
$miModeAsk.Add_Click({
  if ($script:agentLiveOpen) { Stop-LiveAgentSession '' }
  if (Invoke-AgentApi '/api/settings' @{ voiceMode = 'ask' }) { Update-TrayState }
})
[void]$miModeMenu.DropDownItems.AddRange(@($miModeAgent, $miModePaste, $miModeAsk))

$miHkMenu = New-Object System.Windows.Forms.ToolStripMenuItem('Global Hotkey')
$hkOptions = @(
  @{ Key = 'F9';               Label = 'F9 (Recommended)' },
  @{ Key = 'Ctrl+Shift+Space'; Label = 'Ctrl + Shift + Space' },
  @{ Key = 'Alt+Q';            Label = 'Alt + Q' },
  @{ Key = 'Alt+Backquote';    Label = 'Alt + ~' }
)
$hkItems = @{}
foreach ($opt in $hkOptions) {
  $it = New-Object System.Windows.Forms.ToolStripMenuItem($opt.Label)
  $it.Tag = $opt.Key
  $it.Add_Click({
    param($sender, $e)
    $k = [string]$sender.Tag
    if (Invoke-AgentApi '/api/settings' @{ hotkeyPreset = $k }) {
      Update-TrayState
      $notify.ShowBalloonTip(2000, 'Skydive Desktop Agent', "Hotkey updated to: $k.", [System.Windows.Forms.ToolTipIcon]::Info)
    }
  })
  $hkItems[$opt.Key] = $it
  [void]$miHkMenu.DropDownItems.Add($it)
}

$script:miAutopilotForce = New-Object System.Windows.Forms.ToolStripMenuItem('Force Continuous Autopilot')
$script:miAutopilotForce.Add_Click({
  $script:autopilotForceMode = -not $script:autopilotForceMode
  $script:miAutopilotForce.Checked = [bool]$script:autopilotForceMode
})

$miClearCtx = New-Object System.Windows.Forms.ToolStripMenuItem('Clear Session Context')
$miClearCtx.Add_Click({
  if (Invoke-AgentApi '/api/session/clear' @{}) {
    $script:canvasOverlay.ClearAnnotations()
    $script:lastAnnotationsJson = ''
    Update-TrayState
    $notify.ShowBalloonTip(2000, 'Skydive Desktop Agent', 'Session context cleared.', [System.Windows.Forms.ToolTipIcon]::Info)
  }
})

$miStartup = New-Object System.Windows.Forms.ToolStripMenuItem('Run Hidden at Windows Startup')
$miStartup.CheckOnClick = $true
$miStartup.Checked = (Test-Path $startupShortcut)
$miStartup.Add_Click({ Set-AutoStart ([bool]$miStartup.Checked) })

$miExit = New-Object System.Windows.Forms.ToolStripMenuItem('Exit Skydive Agent')
$miExit.Add_Click({
  if ($script:agentLiveOpen) { Stop-LiveAgentSession '' }
  $timer.Stop()
  $notify.Visible = $false
  Stop-BackendServer
  [System.Windows.Forms.Application]::Exit()
})

$menu.Items.AddRange(@(
  $miHeader,
  (New-Object System.Windows.Forms.ToolStripSeparator),
  $miTrigger,
  $miOpen,
  (New-Object System.Windows.Forms.ToolStripSeparator),
  $miModeMenu,
  $script:miAutopilotForce,
  $miHkMenu,
  $miClearCtx,
  (New-Object System.Windows.Forms.ToolStripSeparator),
  $miStartup,
  (New-Object System.Windows.Forms.ToolStripSeparator),
  $miExit
))

$notify.ContextMenuStrip = $menu
$notify.Add_DoubleClick({ Start-Process "$baseUrl/" })

function Update-TrayState {
  $st = Get-AgentStatus
  if (-not $st) {
    Ensure-BackendServer
    $notify.Icon = $icons.offline
    $notify.Text = "Skydive v2.0 - Connecting :$Port"
    $miHeader.Text = "Starting backend on 127.0.0.1:$Port..."
    return
  }

  if ($st.instance -and $script:cachedInstanceId -ne $st.instance) {
    $script:cachedInstanceId = $st.instance
    $script:cachedToken = $null
  }

  $prov = $st.provider
  $ready = [bool]($prov -and $prov.ready)
  $notify.Icon = if ($ready) { $icons.active } else { $icons.warn }

  $script:hotkeyEnabled  = ($st.hotkeyEnabled -ne $false)
  $script:hotkeyPreset   = if ($st.hotkeyPreset) { [string]$st.hotkeyPreset } else { 'F9' }
  $prevMode = $script:voiceMode
  $script:voiceMode      = if ($st.voiceMode) { [string]$st.voiceMode } else { 'agent' }
  if ($prevMode -eq 'agent' -and $script:voiceMode -ne 'agent' -and $script:agentLiveOpen) {
    Stop-LiveAgentSession ''
  }
  $script:voiceAutoEnter = ($st.voiceAutoEnter -eq $true)
  if ($st.executionMode) { $script:executionMode = [string]$st.executionMode }
  if ($script:pendingConfirmCtx -and -not $st.pendingConfirm) {
    # A mode change or interruption invalidates the card without executing it.
    $script:pendingConfirmCtx = $null
    if ($script:hudPill.IsConfirmActive) { $script:hudPill.CancelConfirmCard() }
    if ($script:agentLiveOpen) { Start-LiveAgentListening 'Previous action cancelled.' }
  }
  if ($st.pacing) { $script:pacing = [string]$st.pacing }
  if ($null -ne $st.executionEpoch) {
    $srvEpoch = [int64]$st.executionEpoch
    while ([SkydiveExecutionState]::CurrentEpoch -lt $srvEpoch) {
      [void][SkydiveExecutionState]::BumpEpoch('server_epoch_sync')
    }
  }

  # Sync overlay_annotate state from server status if present
  if ($null -ne $st.activeAnnotations) {
    Apply-OverlayAnnotations $st.activeAnnotations
  }

  Sync-HotkeyRegistration

  $provTag = if (-not $ready) { 'No API/CLI' } elseif ($prov.resolved -eq 'openai-api') { "API ($($prov.openaiVisionModel))" } else { "Codex ($($prov.codexCliModel))" }
  $cnt = if ($st.stats -and $null -ne $st.stats.totalCount) { [int]$st.stats.totalCount } else { 0 }
  $miHeader.Text = "$provTag | Mode: $($script:executionMode) | Mic: $($script:micHealthState) | $cnt turns"

  $tip = "Skydive v2.0 | $provTag | Mic:$($script:micHealthState) | $($script:hotkeyPreset)"
  if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
  $notify.Text = $tip

  if ($script:voiceMode -eq 'agent') {
    $miTrigger.Text = if ($script:agentLiveOpen) { "Stop Live Skydive Agent ($($script:hotkeyPreset))" } else { "Start Live Skydive Agent ($($script:hotkeyPreset))" }
  } elseif (-not $script:audioEngine.IsListening) {
    $miTrigger.Text = "Start Recording ($($script:hotkeyPreset))"
  }

  $miModeAgent.Checked = ($script:voiceMode -eq 'agent')
  $miModePaste.Checked = ($script:voiceMode -eq 'paste')
  $miModeAsk.Checked   = ($script:voiceMode -eq 'ask')
  foreach ($k in $hkItems.Keys) {
    $hkItems[$k].Checked = ($k -eq $script:hotkeyPreset)
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({ Update-TrayState })
$timer.Start()

Start-Sleep -Milliseconds 600
Update-TrayState
$notify.ShowBalloonTip(
  2800,
  'Skydive Desktop Agent v2.0 Ready',
  "Press $($script:hotkeyPreset) for Live 24 FPS DIB + WASAPI + LL Takeover Hook.",
  [System.Windows.Forms.ToolTipIcon]::Info
)

[System.Windows.Forms.Application]::Run()

# ============================================================================
# Clean Shutdown & Native Resource Disposal
# ============================================================================
try { $timer.Dispose() } catch {}
Stop-SettleTimer
Abort-AllHttpJobs
try { $script:recClockTimer.Dispose() } catch {}
try { $script:audioEngine.Dispose() } catch {}
try { $script:inputEngine.StopPhysicalTakeoverHook(); $script:inputEngine.Dispose() } catch {}
try { $script:visionEngine.StopVideoStream(); $script:visionEngine.Dispose() } catch {}
try { $script:hotkeyWin.Dispose() } catch {}
try { $script:canvasOverlay.Dispose() } catch {}
try { $script:hudPill.Dispose() } catch {}
try { $notify.Dispose() } catch {}
foreach ($ic in $icons.Values) { try { $ic.Dispose() } catch {} }
try { if (Test-Path $trayPidFile) { Remove-Item $trayPidFile -Force } } catch {}
try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
