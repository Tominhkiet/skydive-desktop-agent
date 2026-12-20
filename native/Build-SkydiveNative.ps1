param(
  [string]$SourceDir = $PSScriptRoot,
  [string]$OutDir = $PSScriptRoot,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($SourceDir)) {
  $SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $OutDir = $SourceDir
}

$capFile = Join-Path $SourceDir 'SkydiveCaptureInput.cs'
$hudFile = Join-Path $SourceDir 'SkydiveAudioHud.cs'

if (-not (Test-Path -LiteralPath $capFile)) {
  throw "Missing native source file: $capFile"
}
if (-not (Test-Path -LiteralPath $hudFile)) {
  throw "Missing native source file: $hudFile"
}

if (-not (Test-Path -LiteralPath $OutDir)) {
  New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
}

$dllPath = Join-Path $OutDir 'SkydiveNative.dll'
$hashPath = Join-Path $OutDir 'SkydiveNative.sha256'

# Compute combined SHA-256 of SkydiveCaptureInput.cs + SkydiveAudioHud.cs
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $capBytes = [System.IO.File]::ReadAllBytes($capFile)
  $hudBytes = [System.IO.File]::ReadAllBytes($hudFile)
  $sepBytes = [System.Text.Encoding]::ASCII.GetBytes("`n--SKYDIVE-NATIVE-V2--`n")
  $combined = New-Object byte[] ($capBytes.Length + $sepBytes.Length + $hudBytes.Length)
  [System.Buffer]::BlockCopy($capBytes, 0, $combined, 0, $capBytes.Length)
  [System.Buffer]::BlockCopy($sepBytes, 0, $combined, $capBytes.Length, $sepBytes.Length)
  [System.Buffer]::BlockCopy($hudBytes, 0, $combined, $capBytes.Length + $sepBytes.Length, $hudBytes.Length)
  $hashBytes = $sha.ComputeHash($combined)
  $currentHash = ([System.BitConverter]::ToString($hashBytes)).Replace('-', '').ToLowerInvariant()
} finally {
  $sha.Dispose()
}

if (-not $Force -and (Test-Path -LiteralPath $dllPath) -and (Test-Path -LiteralPath $hashPath)) {
  $cachedHash = ([System.IO.File]::ReadAllText($hashPath)).Trim().ToLowerInvariant()
  if ($cachedHash -eq $currentHash) {
    return $dllPath
  }
}

$fxDir = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319'
$cscPath = Join-Path $fxDir 'csc.exe'
if (-not (Test-Path -LiteralPath $cscPath)) {
  throw "C# 5.0 compiler not found at: $cscPath"
}

$refs = @(
  (Join-Path $fxDir 'System.dll'),
  (Join-Path $fxDir 'System.Core.dll'),
  (Join-Path $fxDir 'System.Drawing.dll'),
  (Join-Path $fxDir 'System.Windows.Forms.dll'),
  (Join-Path $fxDir 'System.Web.Extensions.dll'),
  (Join-Path $fxDir 'WPF\UIAutomationClient.dll'),
  (Join-Path $fxDir 'WPF\UIAutomationTypes.dll'),
  (Join-Path $fxDir 'WPF\WindowsBase.dll')
)

foreach ($r in $refs) {
  if (-not (Test-Path -LiteralPath $r)) {
    throw "Required .NET reference assembly missing: $r"
  }
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("skydive-native-build-$PID-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
$tmpDll = Join-Path $tmpDir 'SkydiveNative.dll'

$cscArgs = New-Object System.Collections.Generic.List[string]
$cscArgs.Add('/target:library')
$cscArgs.Add('/unsafe')
$cscArgs.Add('/optimize+')
$cscArgs.Add('/nologo')
$cscArgs.Add("/out:$tmpDll")
foreach ($r in $refs) {
  $cscArgs.Add("/r:$r")
}
$cscArgs.Add($capFile)
$cscArgs.Add($hudFile)

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $cscPath
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true

$quoted = foreach ($a in $cscArgs) {
  if ($a -match '\s') { '"' + $a.Replace('"', '\"') + '"' } else { $a }
}
$psi.Arguments = ($quoted -join ' ')

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
[void]$proc.Start()
$stdout = $proc.StandardOutput.ReadToEnd()
$stderr = $proc.StandardError.ReadToEnd()
$proc.WaitForExit()
$exitCode = $proc.ExitCode
$proc.Dispose()

if ($exitCode -ne 0 -or -not (Test-Path -LiteralPath $tmpDll)) {
  Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  $diag = (($stdout + "`n" + $stderr).Trim())
  throw "Failed to compile SkydiveNative.dll (csc exit=$exitCode):`n$diag"
}

try {
  if (Test-Path -LiteralPath $dllPath) {
    Remove-Item -LiteralPath $dllPath -Force
  }
  Move-Item -LiteralPath $tmpDll -Destination $dllPath -Force
} catch {
  throw "Compiled SkydiveNative.dll succeeded but could not replace locked target '$dllPath': $($_.Exception.Message)"
} finally {
  Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}

[System.IO.File]::WriteAllText($hashPath, $currentHash, [System.Text.Encoding]::ASCII)
return $dllPath
