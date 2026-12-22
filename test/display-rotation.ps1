# Compile the production rotation class with a fake driver. No user32 calls
# are made by any scenario, including when the adapter reports success.
param([string]$NativeDir = (Join-Path $PSScriptRoot '..\native'))
$ErrorActionPreference = 'Stop'
$dll = & (Join-Path $NativeDir 'Build-SkydiveNative.ps1')
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Path $dll
$source = [IO.File]::ReadAllText((Join-Path $NativeDir 'SkydiveCaptureInput.cs'))
$start = $source.IndexOf('internal class SkydiveDisplayRotation {')
$end = $source.IndexOf('public sealed class SkydiveActionItem {')
if ($start -lt 0 -or $end -le $start) { throw 'Missing display implementation' }
$rotation = $source.Substring($start, $end - $start)
$tests = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
$rotation

internal sealed class FakeDisplay : SkydiveDisplayRotation {
  internal Mode Current = new Mode { Size = 220, Width = 1920, Height = 1080 };
  internal int Secondaries = 1, Tested, Applied, TestError, ApplyError;
  internal bool FailRead, Replaced, Stale, ModeChanged, IgnoreApply;
  internal string Target;
  internal SkydiveActionExecResult Result;

  internal override IEnumerable<string> Devices(bool primary) {
    if (primary) yield return Replaced && Tested > 0 ? "new" : "main";
    else for (int i = 0; i < Secondaries; i++) yield return "second" + i;
  }
  internal override bool Read(string device, out Mode mode) {
    mode = Current;
    if (ModeChanged && Tested > 0) mode.Width++;
    return !FailRead;
  }
  internal override int Change(string device, Mode mode, uint flags) {
    Target = device;
    if (mode.Fields != 0x180080 || mode.Size != 220) return -91;
    if (flags == 2) {
      Tested++;
      if (Stale) SkydiveExecutionState.BumpEpoch("test");
      return TestError;
    }
    if (flags != 0 || Tested != Applied + 1) return -92;
    Applied++;
    if (ApplyError == 0 && !IgnoreApply) Current = mode;
    return ApplyError;
  }
  internal bool Run(string target, int degrees, long offset = 0) {
    Result = new SkydiveActionExecResult();
    return Apply(target, degrees, SkydiveExecutionState.CurrentEpoch + offset, Result);
  }
}

public static class DisplayTests {
  private static void Check(bool condition, string name) {
    if (!condition) throw new Exception(name);
  }
  public static void Run() {
    var d = new FakeDisplay();
    Check(d.Run("primary", 180) && d.Current.Orientation == 2 && d.Target == "main", "flip");
    Check(d.Run("primary", 180) && d.Applied == 1 && d.Tested == 1, "repeat");
    Check(d.Run("primary", 0) && d.Current.Orientation == 0 && d.Applied == 2, "restore");
    d = new FakeDisplay();
    d.Current.Orientation = 1; d.Current.Width = 1080; d.Current.Height = 1920;
    Check(d.Run("secondary", 180) && d.Target == "second0" && d.Current.Width == 1920 &&
          d.Current.Height == 1080 && !d.Result.AppliedUnverified, "portrait and target");
    foreach (int count in new int[] {0, 2}) {
      d = new FakeDisplay { Secondaries = count };
      Check(!d.Run("secondary", 180) && d.Tested == 0 && d.Applied == 0, "ambiguous secondary");
    }
    d = new FakeDisplay();
    Check(!d.Run("all", 180) && !d.Run("primary", 90) && d.Tested == 0, "input validation");
    Check(!d.Run("primary", 180, -1) && d.Tested == 0, "stale before test");
    d = new FakeDisplay { FailRead = true };
    Check(!d.Run("primary", 180) && d.Tested == 0, "failed read");
    d = new FakeDisplay { TestError = -2 };
    Check(!d.Run("primary", 180) && d.Applied == 0 && d.Result.Error.Contains("-2"), "unsupported mode");
    d = new FakeDisplay { Replaced = true };
    Check(!d.Run("primary", 180) && d.Applied == 0, "hot plug");
    d = new FakeDisplay { ModeChanged = true };
    Check(!d.Run("primary", 180) && d.Applied == 0, "mode race");
    d = new FakeDisplay { Stale = true };
    Check(!d.Run("primary", 180) && d.Applied == 0 && d.Result.Error == "epoch_mismatch", "interrupt");
    d = new FakeDisplay { ApplyError = -1 };
    Check(!d.Run("primary", 180) && d.Applied == 1 && d.Result.Error.Contains("-1"), "apply failed");
    d = new FakeDisplay { IgnoreApply = true };
    Check(!d.Run("primary", 180) && d.Applied == 1 && d.Result.AppliedUnverified, "unverified");
  }
}
"@
Add-Type -TypeDefinition $tests -ReferencedAssemblies @('System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll',$dll)
[DisplayTests]::Run()
Write-Output 'Display emulator checks passed'
