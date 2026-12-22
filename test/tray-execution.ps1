# Replay server responses in Windows PowerShell without sending input or opening the tray.
$ErrorActionPreference = 'Stop'
$dll = & (Join-Path $PSScriptRoot '..\native\Build-SkydiveNative.ps1')
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Path $dll

$tray = Join-Path $PSScriptRoot '..\src\tray-agent.ps1'
$errors = $null
$tokens = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($tray, [ref]$tokens, [ref]$errors)
if ($errors) { throw $errors[0] }
$names = 'Complete-PendingHttpJob', 'Drain-StreamingAgentJobLines', 'Test-StopAutopilotText',
  'Convert-ActionsToNativeItems', 'Convert-NormToScreenPoint'
$functions = $ast.FindAll({
  param($node)
  $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in $names
}, $true)
if ($functions.Count -ne $names.Count) { throw 'Missing tray handler' }
foreach ($fn in $functions) { . ([scriptblock]::Create($fn.Extent.Text)) }

$script:agentLiveOpen = $true
$script:agentHistory = New-Object 'System.Collections.Generic.List[string]'
$script:recentAgentReplies = New-Object 'System.Collections.Generic.List[string]'
$script:hudPill = [pscustomobject]@{ State = '' }
$hudPill | Add-Member ScriptMethod SetState { param($state, $message) $this.State = $state }
$script:inputEngine = [pscustomobject]@{ Calls = 0; Items = $null }
$inputEngine | Add-Member ScriptMethod ExecuteActionPlanAsync {
  param($items, $epoch, $vision, $callback)
  $this.Calls++
  $this.Items = $items
}
function Show-SafetyConfirmGate($eventData, $tag) { $script:cards.Add($eventData) }
function Start-LiveAgentListening($message) { throw "Unexpected return to listening: $message" }

function Test-TrayReply($kind, $json, [switch]$ExpectCard) {
  $script:cards = New-Object 'System.Collections.Generic.List[object]'
  $script:actionPlanRunning = $false
  $script:inputEngine.Calls = 0
  $script:inputEngine.Items = $null
  $script:hudPill.State = ''
  $snap = @{ Focus = (New-Object SkydiveFocusDiag) }
  $job = @{
    JobKind = $kind
    StatusCode = 200
    Tag = @{ Goal = 'close tab'; Step = 1; PreSnap = $snap; FramePack = @{ Latest = $snap } }
    Lines = (New-Object 'System.Collections.Concurrent.ConcurrentQueue[string]')
    ResponseBytes = [Text.Encoding]::UTF8.GetBytes($json)
  }
  if ($kind -eq 'agent_step') { $job.Lines.Enqueue($json) }
  Complete-PendingHttpJob $job
  if ($ExpectCard) {
    if ($inputEngine.Calls -ne 0 -or $cards.Count -ne 1 -or $cards[0].action.arg -ne 'ctrl+w') {
      throw "Expected one confirmation and no execution for $kind"
    }
    return
  }
  $items = $inputEngine.Items
  if ($cards.Count -ne 0 -or $inputEngine.Calls -ne 1 -or $hudPill.State -ne 'Acting' -or
      $items -isnot [SkydiveActionItem[]] -or $items.Length -ne 1 -or
      $items[0].Kind -ne 'key' -or $items[0].Arg -ne 'ctrl+w') {
    throw "Expected exactly one Ctrl+W and no confirmation for $kind"
  }
}

Test-TrayReply transcribe_agent '{"text":"close tab","instantPlan":{"ok":true,"actions":[{"kind":"key","arg":"ctrl+w"}]}}'
Test-TrayReply agent_step '{"type":"plan_done","ok":true,"actions":[{"kind":"key","arg":"ctrl+w"}]}'
Test-TrayReply transcribe_agent '{"text":"close tab","instantPlan":{"ok":true,"actions":[{"kind":"key","arg":"ctrl+w"}],"presentationId":"demo","requiresConfirm":true}}' -ExpectCard
Test-TrayReply agent_step '{"type":"confirm_required","presentationId":"demo","action":{"kind":"key","arg":"ctrl+w"}}' -ExpectCard

# Check the exact set of Settings pages without opening a window.
$pages = [SkydiveInputEngine].GetMethod('IsVoiceSettingsPage', [Reflection.BindingFlags]'Static,NonPublic')
foreach ($page in 'ms-settings:', 'ms-settings:sound', 'ms-settings:bluetooth', 'ms-settings:network-wifi', 'ms-settings:display', 'ms-settings:privacy-microphone') {
  if (-not $pages.Invoke($null, @($page))) { throw "Missing settings page $page" }
}
foreach ($page in 'ms-settings:other', 'ms-settings:sound?extra', 'ms-settings:display x', 'other:sound') {
  if ($pages.Invoke($null, @($page))) { throw "Unexpected settings page $page" }
}
