# Use an isolated test server and real tray transport. No desktop input is sent.
param([Parameter(Mandatory)][int]$Port, [Parameter(Mandatory)][string]$BuildDir)
$ErrorActionPreference = 'Stop'
$baseUrl = "http://127.0.0.1:$Port"
$headers = @{ 'X-Skydive-Token' = $env:SKYDIVE_TEST_TOKEN }
function Get-ControlToken { return $env:SKYDIVE_TEST_TOKEN }
$tray = Join-Path $PSScriptRoot '..\src\tray-agent.ps1'
$dll = & (Join-Path $PSScriptRoot '..\native\Build-SkydiveNative.ps1') -OutDir $BuildDir
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Path $dll
$tokens = $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($tray, [ref]$tokens, [ref]$errors)
if ($errors) { throw $errors[0] }
$fn = $ast.Find({
  param($node)
  $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Send-VoiceReceipt'
}, $true)
if (-not $fn) { throw 'Missing receipt handler' }
. ([scriptblock]::Create($fn.Extent.Text))
$script:agentLiveOpen = $true
$script:agentAbortRequested = $false
function Get-VoiceTestState {
  Invoke-RestMethod -Uri "$baseUrl/api/voice/tools" -Headers $headers -TimeoutSec 3
}
foreach ($case in 'success', 'aborted', 'stale', 'unverified', 'earlyFailure') {
  $before = Get-VoiceTestState
  $goal = if ($case -eq 'success') { 'open YouTube' } else { 'open Gmail' }
  $body = @{ goal = $goal; step = 1; voiceReceipt = $true; sttMs = 37 } | ConvertTo-Json -Compress
  $plan = Invoke-RestMethod -Uri "$baseUrl/api/voice/agent-step" -Method Post -Body $body -Headers $headers -ContentType 'application/json' -TimeoutSec 3
  if (-not $plan.receiptId -or $plan.timings.route -ne 'local') { throw "Missing receipt for $case" }
  $planned = Get-VoiceTestState
  if ($planned.context.platform -ne $before.context.platform -or $planned.timings.Count -ne $before.timings.Count) {
    throw "Premature result for $case"
  }
  $ctx = @{
    ReceiptId = $plan.receiptId
    Epoch = [SkydiveExecutionState]::CurrentEpoch
    EarlyExecutionMs = 9.0
    ExecuteUtc = [DateTime]::UtcNow.AddMilliseconds(-10)
    FinalUtc = [DateTime]::UtcNow.AddMilliseconds(-90)
    EarlyFailed = ($case -eq 'earlyFailure')
  }
  if ($case -eq 'stale') { $ctx.Epoch-- }
  $result = New-Object SkydiveActionExecResult
  $result.Ok = $true
  $result.ExecutedCount = 1
  $result.Aborted = ($case -eq 'aborted')
  $result.AppliedUnverified = ($case -eq 'unverified')
  Send-VoiceReceipt $ctx $result
  $deadline = [DateTime]::UtcNow.AddSeconds(4)
  do {
    Start-Sleep -Milliseconds 35
    $after = Get-VoiceTestState
  } while ($after.timings.Count -eq $before.timings.Count -and [DateTime]::UtcNow -lt $deadline)
  $metric = $after.timings[0]
  if ($after.context.platform -ne 'youtube' -or $after.timings.Count -ne ($before.timings.Count + 1) -or
      $metric.success -ne ($case -eq 'success') -or $metric.sttMs -ne 37 -or
      $metric.executionMs -lt 18 -or $metric.sinceFinalMs -lt 89) {
    throw "Unexpected timing or context after $case"
  }
}
Write-Output 'Tray receipt checks passed'
