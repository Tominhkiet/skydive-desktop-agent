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
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing,UIAutomationClient,UIAutomationTypes,WindowsBase -TypeDefinition @"
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Windows.Automation;

public static class SkydiveTrayIcon {
  [DllImport("user32.dll", CharSet = CharSet.Auto)]
  public static extern bool DestroyIcon(IntPtr handle);
}

public sealed class SkydiveUiMark {
  public int Id;
  public string Role;
  public string Name;
  public int NormX;
  public int NormY;
  public int ScreenX;
  public int ScreenY;
}

public sealed class SkydiveFocusDiag {
  public string WindowTitle;
  public string FocusRole;
  public bool HasCaret;
}

public sealed class SkydiveScreenFrame {
  public string DataUrl;
  public string FocusCropDataUrl;
  public string FocusCropLabel;
  public byte[] LumaSig;
  public int MonitorIndex;
  public int MonitorLeft;
  public int MonitorTop;
  public int ScreenWidth;
  public int ScreenHeight;
  public int CursorX;
  public int CursorY;
  public string ActiveWindowTitle;
  public SkydiveUiMark[] UiMarks;
  public bool CaptureOk;
  public DateTime CapturedUtc;
}

public sealed class SkydiveNative : NativeWindow, IDisposable {
  [DllImport("user32.dll")]
  private static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool AllowSetForegroundWindow(int dwProcessId);
  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  private static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")]
  private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")]
  private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);
  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")]
  private static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")]
  private static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")]
  private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")]
  private static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")]
  private static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll")]
  private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
  [DllImport("gdi32.dll")]
  private static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll")]
  private static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int nWidth, int nHeight);
  [DllImport("gdi32.dll")]
  private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);
  [DllImport("gdi32.dll")]
  private static extern bool DeleteObject(IntPtr hObject);
  [DllImport("gdi32.dll")]
  private static extern bool BitBlt(IntPtr hdcDest, int nXDest, int nYDest, int nWidth, int nHeight, IntPtr hdcSrc, int nXSrc, int nYSrc, int dwRop);

  [DllImport("winmm.dll")]
  private static extern int waveInGetNumDevs();
  [DllImport("winmm.dll")]
  private static extern int waveInOpen(out IntPtr hWaveIn, int uDeviceID, ref WAVEFORMATEX lpFormat, WaveInProc dwCallback, IntPtr dwInstance, int dwFlags);
  [DllImport("winmm.dll")]
  private static extern int waveInPrepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, int uSize);
  [DllImport("winmm.dll")]
  private static extern int waveInUnprepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, int uSize);
  [DllImport("winmm.dll")]
  private static extern int waveInAddBuffer(IntPtr hWaveIn, IntPtr lpWaveInHdr, int uSize);
  [DllImport("winmm.dll")]
  private static extern int waveInStart(IntPtr hWaveIn);
  [DllImport("winmm.dll")]
  private static extern int waveInReset(IntPtr hWaveIn);
  [DllImport("winmm.dll")]
  private static extern int waveInClose(IntPtr hWaveIn);

  private delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct GUITHREADINFO {
    public int cbSize;
    public int flags;
    public IntPtr hwndActive;
    public IntPtr hwndFocus;
    public IntPtr hwndCapture;
    public IntPtr hwndMenuOwner;
    public IntPtr hwndMoveSize;
    public IntPtr hwndCaret;
    public RECT rcCaret;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct WAVEHDR {
    public IntPtr lpData;
    public uint dwBufferLength;
    public uint dwBytesRecorded;
    public IntPtr dwUser;
    public uint dwFlags;
    public uint dwLoops;
    public IntPtr lpNext;
    public IntPtr reserved;
  }

  private static ImageCodecInfo _jpegCodec;
  private static volatile int _activeMonLeft = 0;
  private static volatile int _activeMonTop = 0;
  private static volatile int _activeMonWidth = 1920;
  private static volatile int _activeMonHeight = 1080;

  static SkydiveNative() {
    try { SetProcessDPIAware(); } catch {}
    try {
      if (Screen.PrimaryScreen != null) {
        Rectangle b = Screen.PrimaryScreen.Bounds;
        _activeMonLeft = b.Left;
        _activeMonTop = b.Top;
        _activeMonWidth = Math.Max(320, b.Width);
        _activeMonHeight = Math.Max(240, b.Height);
      }
    } catch {}
  }

  private static ImageCodecInfo GetJpegCodec() {
    if (_jpegCodec != null) return _jpegCodec;
    ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
    for (int i = 0; i < codecs.Length; i++) {
      if (string.Equals(codecs[i].MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase)) {
        _jpegCodec = codecs[i];
        return _jpegCodec;
      }
    }
    return null;
  }

  public event EventHandler<int> HotKeyPressed;
  public event EventHandler<int> VoiceSignalReady;
  public volatile bool VadAutoStopEnabled = false;
  public volatile int CooldownMs = 0;

  private IntPtr _hwndSelf = IntPtr.Zero;
  private IntPtr _hWave = IntPtr.Zero;
  private readonly WaveInProc _cb;
  private readonly List<IntPtr> _hdrPtrs = new List<IntPtr>();
  private readonly List<IntPtr> _bufPtrs = new List<IntPtr>();
  private MemoryStream _pcmStream;
  private volatile bool _recording;
  private volatile int _currentRms = 0;
  private volatile int _noiseFloor = 130;
  private volatile bool _hasSpoken = false;
  private volatile bool _vadTriggered = false;
  private volatile bool _speculativeReady = false;
  private bool _speculativeDispatched = false;
  private int _speculativeSpokenSnap = 0;
  private int _speechChunks = 0;
  private int _silenceMs = 0;
  private int _totalRecMs = 0;
  private volatile int _spokenMs = 0;
  private int _peakRms = 0;
  private int _hwSampleRate = 48000;
  private int _hwChannels = 2;
  private int _outSampleRate = 16000;
  private readonly object _sync = new object();

  public SkydiveNative() {
    CreateParams cp = new CreateParams();
    cp.Caption = "SkydiveHotkeySink";
    this.CreateHandle(cp);
    _hwndSelf = this.Handle;
    _cb = new WaveInProc(OnWaveIn);
  }

  public static int GetMicCount() { return waveInGetNumDevs(); }
  public bool IsRecording { get { return _recording; } }
  public int CurrentRms { get { return _currentRms; } }
  public bool HasSpoken { get { return _hasSpoken; } }
  public int SpokenMs { get { return _spokenMs; } }

  public bool ConsumeVadTriggered() {
    if (!_vadTriggered) return false;
    _vadTriggered = false;
    return true;
  }

  public bool ConsumeSpeculativeReady() {
    if (!_speculativeReady) return false;
    _speculativeReady = false;
    return true;
  }

  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0312) {
      int id = m.WParam.ToInt32();
      var h = HotKeyPressed;
      if (h != null) h(this, id);
      return;
    }
    if (m.Msg == 0x8029 || m.Msg == 0x802A) {
      int sigKind = (m.Msg == 0x8029) ? 1 : 2;
      var vs = VoiceSignalReady;
      if (vs != null) vs(this, sigKind);
      return;
    }
    base.WndProc(ref m);
  }

  public static string GetWindowTitleSafe(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    try {
      int len = GetWindowTextLengthW(hWnd);
      if (len <= 0) return "";
      int cap = Math.Min(220, len + 2);
      StringBuilder sb = new StringBuilder(cap);
      GetWindowTextW(hWnd, sb, cap);
      return sb.ToString().Trim();
    } catch {
      return "";
    }
  }

  public static string GetOpenWindowsVocabularyB64() {
    try {
      List<string> titles = new List<string>();
      HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      IntPtr hFg = GetForegroundWindow();
      string fgTitle = GetWindowTitleSafe(hFg);
      if (!string.IsNullOrEmpty(fgTitle) && fgTitle != "SkydiveHotkeySink" && fgTitle != "Program Manager") {
        titles.Add(fgTitle);
        seen.Add(fgTitle);
      }
      EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
        if (titles.Count >= 9) return false;
        if (!IsWindowVisible(hWnd)) return true;
        string t = GetWindowTitleSafe(hWnd);
        if (string.IsNullOrEmpty(t) || t.Length < 2) return true;
        if (t == "Program Manager" || t == "SkydiveHotkeySink" || t == "Skydive Desktop Agent") return true;
        if (!seen.Contains(t)) {
          seen.Add(t);
          titles.Add(t.Length > 72 ? t.Substring(0, 72) : t);
        }
        return true;
      }, IntPtr.Zero);
      if (titles.Count == 0) return "";
      string joined = string.Join(" | ", titles.ToArray());
      if (joined.Length > 400) joined = joined.Substring(0, 400);
      return Convert.ToBase64String(Encoding.UTF8.GetBytes(joined));
    } catch {
      return "";
    }
  }

  private static int ReadStereoChannelSample(byte[] buf, int frameIdx, int mode) {
    int off = frameIdx * 4;
    int l = (int)BitConverter.ToInt16(buf, off);
    int r = (int)BitConverter.ToInt16(buf, off + 2);
    if (mode == 1) return l;
    if (mode == 2) return r;
    return (l + r) >> 1;
  }

  private void OnWaveIn(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2) {
    if (uMsg != 0x3C0 || dwParam1 == IntPtr.Zero) return;
    lock (_sync) {
      if (_pcmStream == null) return;
      WAVEHDR hdr = (WAVEHDR)Marshal.PtrToStructure(dwParam1, typeof(WAVEHDR));
      if (hdr.dwBytesRecorded > 0 && hdr.lpData != IntPtr.Zero) {
        byte[] tmp = new byte[hdr.dwBytesRecorded];
        Marshal.Copy(hdr.lpData, tmp, 0, tmp.Length);

        short[] mono = null;
        if (_hwSampleRate == 48000 && _hwChannels == 2) {
          int stereoFrames = tmp.Length / 4;
          int outSamples = stereoFrames / 3; // Direct 48kHz -> 16kHz anti-aliased decimation (50% smaller WAV!)
          if (outSamples > 0) {
            long sqL = 0, sqR = 0, sqMid = 0;
            for (int f = 0; f < stereoFrames; f += 3) {
              int off = f * 4;
              long l = BitConverter.ToInt16(tmp, off);
              long r = BitConverter.ToInt16(tmp, off + 2);
              long m = (l + r) >> 1;
              sqL += l * l;
              sqR += r * r;
              sqMid += m * m;
            }
            long maxSide = sqL >= sqR ? sqL : sqR;
            int chMode = (sqMid * 100 >= maxSide * 72) ? 0 : (sqL >= sqR ? 1 : 2);
            mono = new short[outSamples];
            for (int o = 0; o < outSamples; o++) {
              int f1 = o * 3 + 1;
              if (f1 >= stereoFrames) f1 = stereoFrames - 1;
              int f0 = f1 > 0 ? f1 - 1 : 0;
              int f2 = (f1 + 1 < stereoFrames) ? (f1 + 1) : f1;
              int s0 = ReadStereoChannelSample(tmp, f0, chMode);
              int s1 = ReadStereoChannelSample(tmp, f1, chMode);
              int s2 = ReadStereoChannelSample(tmp, f2, chMode);
              int filt = (s0 + (s1 << 1) + s2) >> 2;
              if (filt > 32767) filt = 32767;
              else if (filt < -32768) filt = -32768;
              mono[o] = (short)filt;
            }
          }
        } else {
          int cnt = tmp.Length / 2;
          if (cnt > 0) {
            mono = new short[cnt];
            Buffer.BlockCopy(tmp, 0, mono, 0, cnt * 2);
          }
        }

        if (mono != null && mono.Length > 0) {
          int sampleCount = mono.Length;
          int chunkMs = (sampleCount * 1000) / Math.Max(8000, _outSampleRate);
          int prevTotalMs = _totalRecMs;
          _totalRecMs += chunkMs;

          if (prevTotalMs >= 80 || !VadAutoStopEnabled) {
            byte[] monoBytes = new byte[sampleCount * 2];
            Buffer.BlockCopy(mono, 0, monoBytes, 0, monoBytes.Length);
            _pcmStream.Write(monoBytes, 0, monoBytes.Length);
          }

          long sumSq = 0;
          for (int s = 0; s < sampleCount; s++) {
            long sv = mono[s];
            sumSq += sv * sv;
          }
          int rms = (int)Math.Sqrt((double)sumSq / (double)sampleCount);
          _currentRms = rms;

          if (CooldownMs > 0) {
            int remCd = CooldownMs - chunkMs;
            CooldownMs = remCd > 0 ? remCd : 0;
            _speechChunks = 0;
            _silenceMs = 0;
            _peakRms = 0;
          } else if (VadAutoStopEnabled && !_vadTriggered && _totalRecMs >= 100) {
            int speechThresh = Math.Max(230, Math.Min(1450, (_noiseFloor * 12) / 5 + 135));
            int continueThresh = Math.Max(108, _noiseFloor + ((speechThresh - _noiseFloor) * 25) / 100);
            if (rms >= speechThresh) {
              _speechChunks++;
              _silenceMs = 0;
              _spokenMs += chunkMs;
              if (rms > _peakRms) _peakRms = rms;
              if ((_spokenMs >= 150 && _peakRms >= speechThresh + 70) || (_spokenMs >= 100 && _peakRms >= speechThresh + 185)) {
                _hasSpoken = true;
              }
              if (_speculativeDispatched && _spokenMs > _speculativeSpokenSnap + 80) {
                _speculativeDispatched = false;
                _speculativeReady = false;
              }
            } else if (_hasSpoken) {
              if (rms >= continueThresh) {
                _spokenMs += chunkMs;
                _silenceMs = 0;
                if (_speculativeDispatched && _spokenMs > _speculativeSpokenSnap + 80) {
                  _speculativeDispatched = false;
                  _speculativeReady = false;
                }
              } else {
                _silenceMs += chunkMs;
                // Phase 1: Dual-Pipeline Speculative Early-STT + UIA/FocusCrop Pre-Capture at 240ms pause!
                if (!_speculativeDispatched && _spokenMs >= 200 && _silenceMs >= 240) {
                  _speculativeDispatched = true;
                  _speculativeSpokenSnap = _spokenMs;
                  _speculativeReady = true;
                  StartPrewarmUiaSnapshot();
                  if (_hwndSelf != IntPtr.Zero) PostMessageW(_hwndSelf, 0x8029, IntPtr.Zero, IntPtr.Zero);
                }
                // Phase 2: Adaptive Energy-Cliff End-of-Turn VAD (460ms clean drop / 560-660ms standard)
                int cliffThresh = _noiseFloor + ((speechThresh - _noiseFloor) * 18) / 100;
                bool cleanDrop = (rms <= cliffThresh && _peakRms >= speechThresh + 130);
                int needSilenceMs = (_spokenMs <= 1800) ? (cleanDrop ? 460 : 560) : (cleanDrop ? 560 : 660);
                if (_silenceMs >= needSilenceMs) {
                  _vadTriggered = true;
                  if (_hwndSelf != IntPtr.Zero) PostMessageW(_hwndSelf, 0x802A, IntPtr.Zero, IntPtr.Zero);
                }
              }
            } else {
              if (_speechChunks > 0) _speechChunks--;
              if (_speechChunks == 0) { _peakRms = 0; _spokenMs = 0; }
              int nextFloor = (_noiseFloor * 7 + rms) / 8;
              _noiseFloor = Math.Max(40, Math.Min(850, nextFloor));
            }
            if (_hasSpoken && _spokenMs >= 25000) {
              _vadTriggered = true;
              if (_hwndSelf != IntPtr.Zero) PostMessageW(_hwndSelf, 0x802A, IntPtr.Zero, IntPtr.Zero);
            }
          }

          int outBytesPerSec = Math.Max(16000, _outSampleRate) * 2;
          int maxIdleBytes = outBytesPerSec * 2;
          int keepPreRoll = ((outBytesPerSec * 85) / 100) & ~1;
          if (VadAutoStopEnabled && !_hasSpoken && _speechChunks == 0 && _pcmStream.Length > maxIdleBytes) {
            byte[] buf = _pcmStream.GetBuffer();
            int len = (int)_pcmStream.Length;
            byte[] tail = new byte[keepPreRoll];
            Buffer.BlockCopy(buf, len - keepPreRoll, tail, 0, keepPreRoll);
            _pcmStream.SetLength(0);
            _pcmStream.Write(tail, 0, keepPreRoll);
          }
        }
      }
      if (_recording && _hWave != IntPtr.Zero) {
        waveInAddBuffer(_hWave, dwParam1, Marshal.SizeOf(typeof(WAVEHDR)));
      }
    }
  }

  public bool StartRecording() {
    lock (_sync) {
      if (_recording) return true;
      if (waveInGetNumDevs() <= 0) return false;
      WAVEFORMATEX fmt = new WAVEFORMATEX();
      fmt.wFormatTag = 1;
      fmt.nChannels = 2;
      fmt.nSamplesPerSec = 48000;
      fmt.wBitsPerSample = 16;
      fmt.nBlockAlign = 4;
      fmt.nAvgBytesPerSec = 192000;
      fmt.cbSize = 0;

      int rc = waveInOpen(out _hWave, -1, ref fmt, _cb, IntPtr.Zero, 0x00030000);
      if (rc == 0 && _hWave != IntPtr.Zero) {
        _hwSampleRate = 48000;
        _hwChannels = 2;
        _outSampleRate = 16000;
      } else {
        fmt.nChannels = 1;
        fmt.nSamplesPerSec = 16000;
        fmt.nBlockAlign = 2;
        fmt.nAvgBytesPerSec = 32000;
        rc = waveInOpen(out _hWave, -1, ref fmt, _cb, IntPtr.Zero, 0x00030000);
        if (rc != 0 || _hWave == IntPtr.Zero) { _hWave = IntPtr.Zero; return false; }
        _hwSampleRate = 16000;
        _hwChannels = 1;
        _outSampleRate = 16000;
      }

      _pcmStream = new MemoryStream(128 * 1024);
      _currentRms = 0;
      _hasSpoken = false;
      _vadTriggered = false;
      _speculativeReady = false;
      _speculativeDispatched = false;
      _speculativeSpokenSnap = 0;
      _speechChunks = 0;
      _silenceMs = 0;
      _totalRecMs = 0;
      _spokenMs = 0;
      _peakRms = 0;
      _recording = true;
      int bufSize = ((_hwSampleRate * _hwChannels * 2 * 40) / 1000) & ~15;
      int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
      for (int i = 0; i < 8; i++) {
        IntPtr dataPtr = Marshal.AllocHGlobal(bufSize);
        IntPtr hdrPtr = Marshal.AllocHGlobal(hdrSize);
        WAVEHDR hdr = new WAVEHDR();
        hdr.lpData = dataPtr;
        hdr.dwBufferLength = (uint)bufSize;
        Marshal.StructureToPtr(hdr, hdrPtr, false);
        waveInPrepareHeader(_hWave, hdrPtr, hdrSize);
        waveInAddBuffer(_hWave, hdrPtr, hdrSize);
        _bufPtrs.Add(dataPtr);
        _hdrPtrs.Add(hdrPtr);
      }
      waveInStart(_hWave);
      return true;
    }
  }

  private static byte[] EncodePcmWithAgcToWav(byte[] pcmBytes, int wavRate) {
    if (pcmBytes == null || pcmBytes.Length < 640) return null;
    int totalSamples = pcmBytes.Length / 2;
    if (totalSamples > 200) {
      long sum = 0;
      for (int i = 0; i < totalSamples; i++) {
        sum += BitConverter.ToInt16(pcmBytes, i * 2);
      }
      int dc = (int)(sum / totalSamples);
      // Trim trailing dead silence (>140ms) so upload is ~50% lighter and crisp
      int lastActiveIdx = totalSamples - 1;
      for (int i = totalSamples - 1; i >= 0; i--) {
        int v = (int)BitConverter.ToInt16(pcmBytes, i * 2) - dc;
        if (v > 165 || v < -165) { lastActiveIdx = i; break; }
      }
      int keepTail = lastActiveIdx + ((wavRate * 140) / 1000);
      if (keepTail >= 400 && keepTail < totalSamples) {
        totalSamples = keepTail;
        byte[] trimmed = new byte[totalSamples * 2];
        Buffer.BlockCopy(pcmBytes, 0, trimmed, 0, trimmed.Length);
        pcmBytes = trimmed;
      }
      int[] hist = new int[128];
      int activeCount = 0;
      for (int i = 0; i < totalSamples; i++) {
        int v = (int)BitConverter.ToInt16(pcmBytes, i * 2) - dc;
        int av = v < 0 ? -v : v;
        if (av >= 120) {
          int bin = av >> 8;
          if (bin > 127) bin = 127;
          hist[bin]++;
          activeCount++;
        }
      }
      if (activeCount >= 400) {
        int targetRank = (activeCount * 95) / 100;
        int acc = 0;
        int p95Bin = 1;
        for (int b = 0; b < 128; b++) {
          acc += hist[b];
          if (acc >= targetRank) { p95Bin = b; break; }
        }
        int p95Amp = Math.Max(220, (p95Bin + 1) * 256);
        double gain = 15500.0 / (double)p95Amp;
        if (gain < 1.0) gain = 1.0;
        else if (gain > 8.5) gain = 8.5;
        for (int i = 0; i < totalSamples; i++) {
          int raw = (int)BitConverter.ToInt16(pcmBytes, i * 2) - dc;
          int scaled = (int)Math.Round((double)raw * gain);
          int sign = scaled < 0 ? -1 : 1;
          int mag = scaled < 0 ? -scaled : scaled;
          if (mag > 26000) {
            mag = 26000 + ((mag - 26000) >> 2);
            if (mag > 32700) mag = 32700;
          }
          int outVal = sign * mag;
          pcmBytes[i * 2] = (byte)(outVal & 0xFF);
          pcmBytes[i * 2 + 1] = (byte)((outVal >> 8) & 0xFF);
        }
      }
    }
    using (MemoryStream ms = new MemoryStream(44 + pcmBytes.Length))
    using (BinaryWriter bw = new BinaryWriter(ms)) {
      bw.Write(Encoding.ASCII.GetBytes("RIFF"));
      bw.Write((uint)(36 + pcmBytes.Length));
      bw.Write(Encoding.ASCII.GetBytes("WAVEfmt "));
      bw.Write((uint)16);
      bw.Write((ushort)1);
      bw.Write((ushort)1);
      bw.Write((uint)wavRate);
      bw.Write((uint)(wavRate * 2));
      bw.Write((ushort)2);
      bw.Write((ushort)16);
      bw.Write(Encoding.ASCII.GetBytes("data"));
      bw.Write((uint)pcmBytes.Length);
      bw.Write(pcmBytes);
      return ms.ToArray();
    }
  }

  public byte[] SnapshotCurrentWav() {
    byte[] copy = null;
    int wavRate = 24000;
    lock (_sync) {
      if (!_recording || _pcmStream == null || _pcmStream.Length < 1600) return null;
      copy = _pcmStream.ToArray();
      wavRate = Math.Max(16000, _outSampleRate);
    }
    return EncodePcmWithAgcToWav(copy, wavRate);
  }

  public byte[] StopRecording() {
    IntPtr hLocal = IntPtr.Zero;
    int wavRate = 24000;
    lock (_sync) {
      if (!_recording && _hWave == IntPtr.Zero) return null;
      _recording = false;
      _vadTriggered = false;
      _speculativeReady = false;
      hLocal = _hWave;
      wavRate = Math.Max(16000, _outSampleRate);
    }
    if (hLocal != IntPtr.Zero) {
      try { waveInReset(hLocal); } catch {}
    }
    byte[] pcmBytes = null;
    lock (_sync) {
      int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
      for (int i = 0; i < _hdrPtrs.Count; i++) {
        try { waveInUnprepareHeader(hLocal, _hdrPtrs[i], hdrSize); } catch {}
        Marshal.FreeHGlobal(_hdrPtrs[i]);
        Marshal.FreeHGlobal(_bufPtrs[i]);
      }
      _hdrPtrs.Clear();
      _bufPtrs.Clear();
      if (hLocal != IntPtr.Zero) {
        try { waveInClose(hLocal); } catch {}
      }
      _hWave = IntPtr.Zero;
      if (_pcmStream != null) {
        pcmBytes = _pcmStream.ToArray();
        _pcmStream.Dispose();
        _pcmStream = null;
      }
    }
    return EncodePcmWithAgcToWav(pcmBytes, wavRate);
  }

  private static Screen ResolveTargetScreen(out int monIdx) {
    monIdx = 0;
    try {
      Screen[] all = Screen.AllScreens;
      if (all == null || all.Length == 0) return Screen.PrimaryScreen;
      Point probe = Cursor.Position;
      IntPtr hFg = GetForegroundWindow();
      if (hFg != IntPtr.Zero) {
        RECT r;
        if (GetWindowRect(hFg, out r) && (r.Right - r.Left) >= 80 && (r.Bottom - r.Top) >= 80) {
          probe = new Point((r.Left + r.Right) / 2, (r.Top + r.Bottom) / 2);
        }
      }
      for (int i = 0; i < all.Length; i++) {
        if (all[i].Bounds.Contains(probe)) {
          monIdx = i;
          return all[i];
        }
      }
      for (int i = 0; i < all.Length; i++) {
        if (all[i].Primary) { monIdx = i; return all[i]; }
      }
      return all[0];
    } catch {
      return Screen.PrimaryScreen;
    }
  }

  private static string ShortControlRole(ControlType ct) {
    if (ct == null) return "Control";
    string p = ct.ProgrammaticName ?? "Control";
    int dot = p.LastIndexOf('.');
    return dot >= 0 ? p.Substring(dot + 1) : p;
  }

  private static SkydiveUiMark[] CollectForegroundUiMarks(Rectangle monBounds, int maxMarks, int budgetMs) {
    IntPtr hFg = GetForegroundWindow();
    if (hFg == IntPtr.Zero) return new SkydiveUiMark[0];
    List<SkydiveUiMark> marks = new List<SkydiveUiMark>();
    try {
      Task worker = Task.Run(delegate {
        try {
          AutomationElement root = AutomationElement.FromHandle(hFg);
          if (root == null) return;
          Condition interactiveCond = new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ComboBox),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.RadioButton),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem)
          );
          Condition visibleCond = new AndCondition(
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false),
            interactiveCond
          );
          AutomationElementCollection found = root.FindAll(TreeScope.Descendants, visibleCond);
          if (found == null) return;
          int scanLimit = Math.Min(found.Count, 140);
          int sw = Math.Max(1, monBounds.Width);
          int sh = Math.Max(1, monBounds.Height);
          for (int i = 0; i < scanLimit && marks.Count < maxMarks; i++) {
            try {
              AutomationElement el = found[i];
              if (el == null) continue;
              System.Windows.Rect wr = el.Current.BoundingRectangle;
              if (wr.IsEmpty || double.IsInfinity(wr.Width) || double.IsNaN(wr.Width)) continue;
              int rw = (int)Math.Round(wr.Width);
              int rh = (int)Math.Round(wr.Height);
              if (rw < 10 || rh < 10 || rh > 260) continue;
              ControlType ct = el.Current.ControlType;
              if (rw > (sw * 92) / 100 && ct != ControlType.Edit) continue;
              int cx = (int)Math.Round(wr.Left + wr.Width * 0.5);
              int cy = (int)Math.Round(wr.Top + wr.Height * 0.5);
              if (cx < monBounds.Left || cx >= monBounds.Right || cy < monBounds.Top || cy >= monBounds.Bottom) continue;

              bool dup = false;
              for (int k = 0; k < marks.Count; k++) {
                int dx = marks[k].ScreenX - cx;
                int dy = marks[k].ScreenY - cy;
                if (dx * dx + dy * dy <= 196) { dup = true; break; }
              }
              if (dup) continue;

              string nm = (el.Current.Name ?? "").Trim();
              if (string.IsNullOrEmpty(nm)) nm = (el.Current.AutomationId ?? "").Trim();
              if (nm.Length > 68) nm = nm.Substring(0, 68);

              SkydiveUiMark mk = new SkydiveUiMark();
              mk.Id = marks.Count + 1;
              mk.Role = ShortControlRole(ct);
              mk.Name = nm;
              mk.ScreenX = cx;
              mk.ScreenY = cy;
              mk.NormX = Math.Max(0, Math.Min(1000, (int)Math.Round(((double)(cx - monBounds.Left) / (double)Math.Max(1, sw - 1)) * 1000.0)));
              mk.NormY = Math.Max(0, Math.Min(1000, (int)Math.Round(((double)(cy - monBounds.Top) / (double)Math.Max(1, sh - 1)) * 1000.0)));
              marks.Add(mk);
            } catch {}
          }
        } catch {}
      });
      if (!worker.Wait(Math.Max(20, budgetMs))) {
        return new SkydiveUiMark[0];
      }
      return marks.ToArray();
    } catch {
      return new SkydiveUiMark[0];
    }
  }

  public static SkydiveFocusDiag GetInputFocusDiagnostics() {
    SkydiveFocusDiag diag = new SkydiveFocusDiag();
    IntPtr hFg = GetForegroundWindow();
    diag.WindowTitle = GetWindowTitleSafe(hFg);
    diag.FocusRole = "None";
    diag.HasCaret = false;
    try {
      uint dummy = 0;
      uint tid = hFg != IntPtr.Zero ? GetWindowThreadProcessId(hFg, out dummy) : 0;
      GUITHREADINFO gti = new GUITHREADINFO();
      gti.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
      if (GetGUIThreadInfo(tid, ref gti)) {
        if ((gti.flags & 0x00000001) != 0 || gti.hwndCaret != IntPtr.Zero) {
          diag.HasCaret = true;
        }
        if (gti.hwndFocus != IntPtr.Zero) {
          diag.FocusRole = "FocusedHwnd";
        }
      }
    } catch {}
    try {
      string role = null;
      Task t = Task.Run(delegate {
        try {
          AutomationElement fe = AutomationElement.FocusedElement;
          if (fe != null) role = ShortControlRole(fe.Current.ControlType);
        } catch {}
      });
      if (t.Wait(22) && !string.IsNullOrEmpty(role)) {
        diag.FocusRole = role;
        if (role == "Edit" || role == "Document") diag.HasCaret = true;
      }
    } catch {}
    return diag;
  }

  private sealed class RawRingSlot {
    public byte[] RawBgr;
    public int Width;
    public int Height;
    public int Stride;
    public byte[] LumaSig;
    public int MonitorIndex;
    public int MonitorLeft;
    public int MonitorTop;
    public int ScreenWidth;
    public int ScreenHeight;
    public int CursorX;
    public int CursorY;
    public string ActiveWindowTitle;
    public DateTime CapturedUtc;
  }

  private static readonly object _ringLock = new object();
  private static readonly RawRingSlot[] _ringSlots = new RawRingSlot[8];
  private static int _ringHead = 0;
  private static int _ringCount = 0;
  private static volatile bool _videoRunning = false;
  private static System.Threading.Thread _videoThread = null;
  private static int _prewarmBusy = 0;
  private static SkydiveScreenFrame _prewarmedSnap = null;
  private static DateTime _prewarmedUtc = DateTime.MinValue;

  private static bool CopyScreenFastSrccopy(Bitmap dstFull, int srcLeft, int srcTop, int w, int h) {
    try {
      using (Graphics g = Graphics.FromImage(dstFull)) {
        g.CopyFromScreen(srcLeft, srcTop, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
        return true;
      }
    } catch {
      return false;
    }
  }

  private static void SampleLuma16x16LockBits(Bitmap bmp, byte[] sig) {
    int w = bmp.Width;
    int h = bmp.Height;
    BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
    try {
      int stride = bd.Stride;
      byte[] rowBuf = new byte[w * 3];
      int idx = 0;
      for (int gy = 0; gy < 16; gy++) {
        int py = Math.Min(h - 1, (gy * h + h / 2) / 16);
        IntPtr rowPtr = new IntPtr(bd.Scan0.ToInt64() + (long)py * (long)stride);
        Marshal.Copy(rowPtr, rowBuf, 0, rowBuf.Length);
        for (int gx = 0; gx < 16; gx++) {
          int px = Math.Min(w - 1, (gx * w + w / 2) / 16);
          int off = px * 3;
          int b = rowBuf[off];
          int g = rowBuf[off + 1];
          int r = rowBuf[off + 2];
          sig[idx++] = (byte)((r * 3 + g * 4 + b) >> 3);
        }
      }
    } finally {
      bmp.UnlockBits(bd);
    }
  }

  private static void DrawCursorCrosshair(Graphics g, int cx, int cy, int limW, int limH) {
    if (cx < 0 || cx >= limW || cy < 0 || cy >= limH) return;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    using (Pen whitePen = new Pen(Color.White, 3f)) {
      g.DrawEllipse(whitePen, cx - 10, cy - 10, 20, 20);
    }
    using (Pen redPen = new Pen(Color.FromArgb(239, 68, 68), 2f)) {
      g.DrawEllipse(redPen, cx - 8, cy - 8, 16, 16);
      g.DrawLine(redPen, cx - 13, cy, cx + 13, cy);
      g.DrawLine(redPen, cx, cy - 13, cx, cy + 13);
    }
    using (SolidBrush redBrush = new SolidBrush(Color.FromArgb(239, 68, 68))) {
      g.FillEllipse(redBrush, cx - 2, cy - 2, 5, 5);
    }
  }

  public static void StartVideoStream(int targetFps) {
    lock (_ringLock) {
      if (_videoRunning && _videoThread != null && _videoThread.IsAlive) return;
      _videoRunning = true;
      int fps = Math.Max(8, Math.Min(30, targetFps));
      int frameIntervalMs = Math.Max(30, 1000 / fps);
      _videoThread = new System.Threading.Thread(delegate() {
        Bitmap reuseFull = null;
        Bitmap reuseScaled = null;
        try {
          while (_videoRunning) {
            int t0 = Environment.TickCount;
            try {
              int monIdx = 0;
              Rectangle bounds = new Rectangle(0, 0, 1920, 1080);
              Screen targetScr = ResolveTargetScreen(out monIdx);
              if (targetScr != null) bounds = targetScr.Bounds;
              int sw = Math.Max(320, bounds.Width);
              int sh = Math.Max(240, bounds.Height);
              int dstW = sw > 1152 ? 1152 : sw;
              int dstH = Math.Max(180, (int)Math.Round((double)sh * (double)dstW / (double)sw));

              if (reuseFull == null || reuseFull.Width != sw || reuseFull.Height != sh) {
                if (reuseFull != null) { try { reuseFull.Dispose(); } catch {} }
                reuseFull = new Bitmap(sw, sh, PixelFormat.Format32bppRgb);
              }
              if (reuseScaled == null || reuseScaled.Width != dstW || reuseScaled.Height != dstH) {
                if (reuseScaled != null) { try { reuseScaled.Dispose(); } catch {} }
                reuseScaled = new Bitmap(dstW, dstH, PixelFormat.Format24bppRgb);
              }

              int relX = sw / 2;
              int relY = sh / 2;
              try {
                Point cur = Cursor.Position;
                relX = cur.X - bounds.Left;
                relY = cur.Y - bounds.Top;
              } catch {}
              IntPtr hFg = GetForegroundWindow();
              string fgTitle = GetWindowTitleSafe(hFg);

              if (CopyScreenFastSrccopy(reuseFull, bounds.Left, bounds.Top, sw, sh)) {
                using (Graphics gScaled = Graphics.FromImage(reuseScaled)) {
                  gScaled.InterpolationMode = InterpolationMode.Bilinear;
                  gScaled.CompositingQuality = CompositingQuality.HighSpeed;
                  gScaled.PixelOffsetMode = PixelOffsetMode.HighSpeed;
                  gScaled.DrawImage(reuseFull, 0, 0, dstW, dstH);
                  int scX = (relX * dstW) / Math.Max(1, sw);
                  int scY = (relY * dstH) / Math.Max(1, sh);
                  DrawCursorCrosshair(gScaled, scX, scY, dstW, dstH);
                }

                BitmapData bd = reuseScaled.LockBits(new Rectangle(0, 0, dstW, dstH), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
                try {
                  int stride = bd.Stride;
                  int totalBytes = stride * dstH;
                  lock (_ringLock) {
                    int writeIdx = (_ringHead + 1) & 7;
                    RawRingSlot slot = _ringSlots[writeIdx];
                    if (slot == null) {
                      slot = new RawRingSlot();
                      _ringSlots[writeIdx] = slot;
                    }
                    if (slot.RawBgr == null || slot.RawBgr.Length != totalBytes) {
                      slot.RawBgr = new byte[totalBytes];
                    }
                    if (slot.LumaSig == null || slot.LumaSig.Length != 256) {
                      slot.LumaSig = new byte[256];
                    }
                    Marshal.Copy(bd.Scan0, slot.RawBgr, 0, totalBytes);
                    int sIdx = 0;
                    for (int gy = 0; gy < 16; gy++) {
                      int py = Math.Min(dstH - 1, (gy * dstH + dstH / 2) / 16);
                      int rowOff = py * stride;
                      for (int gx = 0; gx < 16; gx++) {
                        int px = Math.Min(dstW - 1, (gx * dstW + dstW / 2) / 16);
                        int off = rowOff + px * 3;
                        int b = slot.RawBgr[off];
                        int g = slot.RawBgr[off + 1];
                        int r = slot.RawBgr[off + 2];
                        slot.LumaSig[sIdx++] = (byte)((r * 3 + g * 4 + b) >> 3);
                      }
                    }
                    slot.Width = dstW;
                    slot.Height = dstH;
                    slot.Stride = stride;
                    slot.MonitorIndex = monIdx;
                    slot.MonitorLeft = bounds.Left;
                    slot.MonitorTop = bounds.Top;
                    slot.ScreenWidth = sw;
                    slot.ScreenHeight = sh;
                    slot.CursorX = Math.Max(0, Math.Min(sw, relX));
                    slot.CursorY = Math.Max(0, Math.Min(sh, relY));
                    slot.ActiveWindowTitle = fgTitle;
                    slot.CapturedUtc = DateTime.UtcNow;
                    _ringHead = writeIdx;
                    if (_ringCount < 8) _ringCount++;
                  }
                } finally {
                  reuseScaled.UnlockBits(bd);
                }
              }
            } catch {}
            int spent = unchecked(Environment.TickCount - t0);
            int sleepMs = frameIntervalMs - spent;
            if (sleepMs < 6) sleepMs = 6;
            System.Threading.Thread.Sleep(sleepMs);
          }
        } finally {
          if (reuseScaled != null) { try { reuseScaled.Dispose(); } catch {} }
          if (reuseFull != null) { try { reuseFull.Dispose(); } catch {} }
        }
      });
      _videoThread.IsBackground = true;
      _videoThread.Name = "Skydive24FpsRing";
      _videoThread.Start();
    }
  }

  public static void StopVideoStream() {
    _videoRunning = false;
    lock (_ringLock) {
      _ringCount = 0;
      _prewarmedSnap = null;
    }
  }

  public static int GetVideoRingCount() {
    lock (_ringLock) { return _ringCount; }
  }

  public static SkydiveScreenFrame GetLatestVideoProbe() {
    lock (_ringLock) {
      if (_ringCount > 0) {
        RawRingSlot slot = _ringSlots[_ringHead];
        if (slot != null && slot.LumaSig != null) {
          SkydiveScreenFrame f = new SkydiveScreenFrame();
          f.LumaSig = new byte[256];
          Buffer.BlockCopy(slot.LumaSig, 0, f.LumaSig, 0, 256);
          f.ActiveWindowTitle = slot.ActiveWindowTitle ?? "";
          f.CapturedUtc = slot.CapturedUtc;
          f.CaptureOk = true;
          return f;
        }
      }
    }
    return CaptureScreenSnapshotEx(640, 48, false, false);
  }

  private static string EncodeRawSlotToJpegDataUrl(RawRingSlot slot, long jpegQuality) {
    if (slot == null || slot.RawBgr == null || slot.Width <= 0 || slot.Height <= 0) return "";
    using (Bitmap bmp = new Bitmap(slot.Width, slot.Height, PixelFormat.Format24bppRgb)) {
      BitmapData bd = bmp.LockBits(new Rectangle(0, 0, slot.Width, slot.Height), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
      try {
        int copyStride = Math.Min(bd.Stride, slot.Stride);
        for (int y = 0; y < slot.Height; y++) {
          IntPtr dstRow = new IntPtr(bd.Scan0.ToInt64() + (long)y * (long)bd.Stride);
          Marshal.Copy(slot.RawBgr, y * slot.Stride, dstRow, copyStride);
        }
      } finally {
        bmp.UnlockBits(bd);
      }
      return EncodeBitmapToJpegDataUrl(bmp, jpegQuality);
    }
  }

  public static string GetMotionDeltaFrameDataUrl(byte[] latestSig, int minDiff) {
    RawRingSlot copySlot = null;
    lock (_ringLock) {
      if (_ringCount >= 3) {
        int backSteps = Math.Min(5, _ringCount - 1);
        int olderIdx = (_ringHead - backSteps + 8) & 7;
        RawRingSlot cand = _ringSlots[olderIdx];
        if (cand != null && cand.RawBgr != null && cand.LumaSig != null) {
          if (ComputeFrameDiff(cand.LumaSig, latestSig) >= minDiff) {
            copySlot = new RawRingSlot();
            copySlot.Width = cand.Width;
            copySlot.Height = cand.Height;
            copySlot.Stride = cand.Stride;
            copySlot.RawBgr = new byte[cand.RawBgr.Length];
            Buffer.BlockCopy(cand.RawBgr, 0, copySlot.RawBgr, 0, cand.RawBgr.Length);
          }
        }
      }
    }
    if (copySlot == null) return "";
    return EncodeRawSlotToJpegDataUrl(copySlot, 58);
  }

  public static void StartPrewarmUiaSnapshot() {
    if (System.Threading.Interlocked.CompareExchange(ref _prewarmBusy, 1, 0) != 0) return;
    Task.Run(delegate {
      try {
        SkydiveScreenFrame snap = CaptureScreenSnapshotEx(1152, 64, true, true);
        if (snap != null && snap.CaptureOk) {
          lock (_ringLock) {
            _prewarmedSnap = snap;
            _prewarmedUtc = DateTime.UtcNow;
          }
        }
      } catch {} finally {
        System.Threading.Interlocked.Exchange(ref _prewarmBusy, 0);
      }
    });
  }

  public static SkydiveScreenFrame ConsumePrewarmedOrCapture(bool includeUiMarks, bool includeFocusCrop) {
    if (includeUiMarks) {
      string curTitle = GetWindowTitleSafe(GetForegroundWindow());
      lock (_ringLock) {
        if (_prewarmedSnap != null && (DateTime.UtcNow - _prewarmedUtc).TotalMilliseconds <= 550) {
          if (string.Equals(_prewarmedSnap.ActiveWindowTitle ?? "", curTitle ?? "", StringComparison.Ordinal)) {
            SkydiveScreenFrame hit = _prewarmedSnap;
            _prewarmedSnap = null;
            return hit;
          }
        }
      }
    }
    return CaptureScreenSnapshotEx(1152, 64, includeUiMarks, includeFocusCrop);
  }

  private static string EncodeBitmapToJpegDataUrl(Bitmap bmp, long jpegQuality) {
    using (MemoryStream ms = new MemoryStream(80 * 1024)) {
      ImageCodecInfo codec = GetJpegCodec();
      if (codec != null) {
        using (EncoderParameters ep = new EncoderParameters(1)) {
          ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, jpegQuality);
          bmp.Save(ms, codec, ep);
        }
      } else {
        bmp.Save(ms, ImageFormat.Jpeg);
      }
      return "data:image/jpeg;base64," + Convert.ToBase64String(ms.ToArray());
    }
  }

  public static SkydiveScreenFrame CaptureScreenSnapshot(int maxWidth, long jpegQuality) {
    return CaptureScreenSnapshotEx(maxWidth, jpegQuality, false, false);
  }

  public static SkydiveScreenFrame CaptureScreenSnapshotEx(int maxWidth, long jpegQuality, bool includeUiMarks, bool includeFocusCrop) {
    int monIdx = 0;
    Rectangle bounds = new Rectangle(0, 0, 1920, 1080);
    try {
      Screen targetScr = ResolveTargetScreen(out monIdx);
      if (targetScr != null) bounds = targetScr.Bounds;
    } catch {}

    int sw = Math.Max(320, bounds.Width);
    int sh = Math.Max(240, bounds.Height);
    if (includeUiMarks || includeFocusCrop) {
      _activeMonLeft = bounds.Left;
      _activeMonTop = bounds.Top;
      _activeMonWidth = sw;
      _activeMonHeight = sh;
    }

    int relX = sw / 2;
    int relY = sh / 2;
    try {
      Point cur = Cursor.Position;
      relX = cur.X - bounds.Left;
      relY = cur.Y - bounds.Top;
    } catch {}

    IntPtr hFg = GetForegroundWindow();
    string fgTitle = GetWindowTitleSafe(hFg);
    SkydiveUiMark[] uiMarks = includeUiMarks ? CollectForegroundUiMarks(bounds, 28, 48) : new SkydiveUiMark[0];

    int dstW = sw > maxWidth ? maxWidth : sw;
    int dstH = Math.Max(180, (int)Math.Round((double)sh * (double)dstW / (double)sw));

    // 16x16 = 256-cell luminance signature for sensitive post-action diff & screen-settle detection
    byte[] sig = new byte[256];
    string dataUrl = "";
    string focusCropUrl = "";
    string focusCropLabel = "";
    bool copiedOk = false;

    using (Bitmap full = new Bitmap(sw, sh, PixelFormat.Format32bppRgb)) {
      copiedOk = CopyScreenFastSrccopy(full, bounds.Left, bounds.Top, sw, sh);
      if (copiedOk && relX >= 0 && relX < sw && relY >= 0 && relY < sh) {
        using (Graphics gFull = Graphics.FromImage(full)) {
          DrawCursorCrosshair(gFull, relX, relY, sw, sh);
        }
      }

      if (copiedOk && includeFocusCrop) {
        try {
          Rectangle cropRect = Rectangle.Empty;
          if (hFg != IntPtr.Zero) {
            RECT wr;
            if (GetWindowRect(hFg, out wr)) {
              Rectangle winRel = new Rectangle(wr.Left - bounds.Left, wr.Top - bounds.Top, wr.Right - wr.Left, wr.Bottom - wr.Top);
              winRel.Intersect(new Rectangle(0, 0, sw, sh));
              if (winRel.Width >= 200 && winRel.Height >= 140 && (winRel.Width * winRel.Height) < (sw * sh * 78) / 100) {
                cropRect = winRel;
                int nx0 = (cropRect.Left * 1000) / sw;
                int ny0 = (cropRect.Top * 1000) / sh;
                int nx1 = (cropRect.Right * 1000) / sw;
                int ny1 = (cropRect.Bottom * 1000) / sh;
                focusCropLabel = string.Format("Cửa sổ active '{0}' [x:{1}..{2}, y:{3}..{4}]",
                  fgTitle.Length > 48 ? fgTitle.Substring(0, 48) : fgTitle, nx0, nx1, ny0, ny1);
              }
            }
          }
          if (cropRect.IsEmpty && sw > 1366 && relX >= 0 && relX < sw && relY >= 0 && relY < sh) {
            int cw = Math.Min(840, sw);
            int ch = Math.Min(480, sh);
            int cx0 = Math.Max(0, Math.Min(sw - cw, relX - cw / 2));
            int cy0 = Math.Max(0, Math.Min(sh - ch, relY - ch / 2));
            cropRect = new Rectangle(cx0, cy0, cw, ch);
            focusCropLabel = string.Format("Vùng nét gốc 1:1 quanh trỏ chuột [x:{0}..{1}, y:{2}..{3}]",
              (cx0 * 1000) / sw, ((cx0 + cw) * 1000) / sw, (cy0 * 1000) / sh, ((cy0 + ch) * 1000) / sh);
          }
          if (!cropRect.IsEmpty && cropRect.Width >= 120 && cropRect.Height >= 100) {
            int outCw = cropRect.Width > 920 ? 920 : cropRect.Width;
            int outCh = Math.Max(100, (int)Math.Round((double)cropRect.Height * (double)outCw / (double)cropRect.Width));
            using (Bitmap cropBmp = new Bitmap(outCw, outCh, PixelFormat.Format24bppRgb)) {
              using (Graphics gCrop = Graphics.FromImage(cropBmp)) {
                gCrop.InterpolationMode = InterpolationMode.HighQualityBilinear;
                gCrop.DrawImage(full, new Rectangle(0, 0, outCw, outCh), cropRect, GraphicsUnit.Pixel);
              }
              focusCropUrl = EncodeBitmapToJpegDataUrl(cropBmp, 76);
            }
          }
        } catch {}
      }

      using (Bitmap scaled = new Bitmap(dstW, dstH, PixelFormat.Format24bppRgb)) {
        using (Graphics gScaled = Graphics.FromImage(scaled)) {
          gScaled.InterpolationMode = InterpolationMode.Bilinear;
          gScaled.CompositingQuality = CompositingQuality.HighSpeed;
          gScaled.PixelOffsetMode = PixelOffsetMode.HighSpeed;
          gScaled.DrawImage(full, 0, 0, dstW, dstH);

          // Sample 16x16 luminance signature via LockBits (<0.03ms, 0 GetPixel calls) BEFORE drawing Set-of-Mark badges!
          SampleLuma16x16LockBits(scaled, sig);

          if (copiedOk && uiMarks != null && uiMarks.Length > 0) {
            gScaled.SmoothingMode = SmoothingMode.AntiAlias;
            using (Font tagFont = new Font("Segoe UI", 8.0f, FontStyle.Bold, GraphicsUnit.Pixel))
            using (SolidBrush bgBrush = new SolidBrush(Color.FromArgb(235, 250, 204, 21)))
            using (SolidBrush fgBrush = new SolidBrush(Color.FromArgb(15, 23, 42)))
            using (Pen borderPen = new Pen(Color.FromArgb(15, 23, 42), 1.2f)) {
              for (int m = 0; m < uiMarks.Length; m++) {
                SkydiveUiMark mk = uiMarks[m];
                int mx = (mk.NormX * dstW) / 1000;
                int my = (mk.NormY * dstH) / 1000;
                string lbl = mk.Id.ToString();
                int bw = lbl.Length >= 2 ? 19 : 14;
                int bh = 13;
                int bx = Math.Max(1, Math.Min(dstW - bw - 2, mx - bw / 2));
                int by = Math.Max(1, Math.Min(dstH - bh - 2, my - bh - 3));
                Rectangle tagRect = new Rectangle(bx, by, bw, bh);
                gScaled.FillRectangle(bgBrush, tagRect);
                gScaled.DrawRectangle(borderPen, tagRect);
                gScaled.DrawString(lbl, tagFont, fgBrush, bx + 2, by + 1);
              }
            }
          }
        }
        dataUrl = EncodeBitmapToJpegDataUrl(scaled, jpegQuality);
      }
    }

    SkydiveScreenFrame snap = new SkydiveScreenFrame();
    snap.DataUrl = dataUrl;
    snap.FocusCropDataUrl = focusCropUrl;
    snap.FocusCropLabel = focusCropLabel;
    snap.LumaSig = sig;
    snap.MonitorIndex = monIdx;
    snap.MonitorLeft = bounds.Left;
    snap.MonitorTop = bounds.Top;
    snap.ScreenWidth = sw;
    snap.ScreenHeight = sh;
    snap.CursorX = Math.Max(0, Math.Min(sw, relX));
    snap.CursorY = Math.Max(0, Math.Min(sh, relY));
    snap.ActiveWindowTitle = fgTitle;
    snap.UiMarks = uiMarks;
    snap.CaptureOk = copiedOk;
    snap.CapturedUtc = DateTime.UtcNow;
    return snap;
  }

  public static int ComputeFrameDiff(byte[] a, byte[] b) {
    if (a == null || b == null || a.Length == 0 || a.Length != b.Length) return 999;
    int sum = 0;
    for (int i = 0; i < a.Length; i++) {
      int d = (int)a[i] - (int)b[i];
      sum += d < 0 ? -d : d;
    }
    return sum / a.Length;
  }

  private static Point NormToScreenPoint(double nx, double ny) {
    double cx = Math.Max(0.0, Math.Min(1000.0, nx));
    double cy = Math.Max(0.0, Math.Min(1000.0, ny));
    int mw = Math.Max(320, _activeMonWidth);
    int mh = Math.Max(240, _activeMonHeight);
    int px = _activeMonLeft + (int)Math.Round((cx / 1000.0) * (double)Math.Max(1, mw - 1));
    int py = _activeMonTop + (int)Math.Round((cy / 1000.0) * (double)Math.Max(1, mh - 1));
    return new Point(px, py);
  }

  public static void MoveCursorNorm(double nx, double ny) {
    Point pt = NormToScreenPoint(nx, ny);
    SetCursorPos(pt.X, pt.Y);
  }

  public static void ClickScreenPixel(int screenX, int screenY, string button, int clicks) {
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;

    ReleaseStuckModifiers();
    SetCursorPos(screenX, screenY);
    System.Threading.Thread.Sleep(26);

    string btn = (button ?? "left").Trim().ToLowerInvariant();
    uint downFlag = MOUSEEVENTF_LEFTDOWN;
    uint upFlag = MOUSEEVENTF_LEFTUP;
    if (btn == "right") {
      downFlag = MOUSEEVENTF_RIGHTDOWN;
      upFlag = MOUSEEVENTF_RIGHTUP;
    } else if (btn == "middle") {
      downFlag = MOUSEEVENTF_MIDDLEDOWN;
      upFlag = MOUSEEVENTF_MIDDLEUP;
    }
    int count = Math.Max(1, Math.Min(3, clicks));
    for (int i = 0; i < count; i++) {
      if (i > 0) System.Threading.Thread.Sleep(55);
      mouse_event(downFlag, 0, 0, 0, UIntPtr.Zero);
      System.Threading.Thread.Sleep(28);
      mouse_event(upFlag, 0, 0, 0, UIntPtr.Zero);
    }
  }

  public static void ClickCursorNorm(double nx, double ny, string button, int clicks) {
    Point pt = NormToScreenPoint(nx, ny);
    ClickScreenPixel(pt.X, pt.Y, button, clicks);
  }

  public static void DragCursorNorm(double fx, double fy, double tx, double ty) {
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    ReleaseStuckModifiers();
    Point p0 = NormToScreenPoint(fx, fy);
    Point p1 = NormToScreenPoint(tx, ty);
    SetCursorPos(p0.X, p0.Y);
    System.Threading.Thread.Sleep(35);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(35);
    int steps = 10;
    for (int s = 1; s <= steps; s++) {
      int ix = p0.X + ((p1.X - p0.X) * s) / steps;
      int iy = p0.Y + ((p1.Y - p0.Y) * s) / steps;
      SetCursorPos(ix, iy);
      System.Threading.Thread.Sleep(15);
    }
    System.Threading.Thread.Sleep(35);
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }

  public static void ScrollCursorNorm(double nx, double ny, int deltaNotches) {
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    if (nx > 0.0 || ny > 0.0) {
      Point pt = NormToScreenPoint(nx, ny);
      SetCursorPos(pt.X, pt.Y);
      System.Threading.Thread.Sleep(15);
    }
    int notches = Math.Max(-30, Math.Min(30, deltaNotches));
    if (notches == 0) notches = -4;
    mouse_event(MOUSEEVENTF_WHEEL, 0, 0, notches * 120, UIntPtr.Zero);
  }

  private static void ReleaseStuckModifiers() {
    const byte VK_SHIFT = 0x10;
    const byte VK_CONTROL = 0x11;
    const byte VK_MENU = 0x12;
    const uint KEYEVENTF_KEYUP = 0x0002;
    if ((GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0) keybd_event(VK_SHIFT, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    if ((GetAsyncKeyState(VK_MENU) & 0x8000) != 0) keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    if ((GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0) keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
  }

  private static bool IsBrowserProcessName(string procName) {
    if (string.IsNullOrEmpty(procName)) return false;
    string n = procName.Trim().ToLowerInvariant();
    return n == "chrome" || n == "msedge" || n == "brave" || n == "firefox" ||
           n == "coccoc" || n == "browser" || n == "opera" || n == "vivaldi" ||
           n == "arc" || n == "zen";
  }

  public static IntPtr FindVisibleBrowserWindow() {
    IntPtr found = IntPtr.Zero;
    try {
      EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
        if (!IsWindowVisible(hWnd)) return true;
        if (GetWindowTextLengthW(hWnd) <= 0) return true;
        StringBuilder sb = new StringBuilder(128);
        GetClassNameW(hWnd, sb, 128);
        string cls = sb.ToString();
        if (cls != "Chrome_WidgetWin_1" && cls != "MozillaWindowClass") return true;
        uint pid = 0;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid == 0) return true;
        try {
          System.Diagnostics.Process pr = System.Diagnostics.Process.GetProcessById((int)pid);
          if (pr != null && IsBrowserProcessName(pr.ProcessName)) {
            found = hWnd;
            return false;
          }
        } catch {}
        return true;
      }, IntPtr.Zero);
    } catch {}
    return found;
  }

  public static void ForceForegroundWindow(IntPtr hTarget) {
    if (hTarget == IntPtr.Zero) return;
    const byte VK_MENU = 0x12;
    const uint KEYEVENTF_KEYUP = 0x0002;
    IntPtr hFg = GetForegroundWindow();
    uint dummy = 0;
    uint fgTid = hFg != IntPtr.Zero ? GetWindowThreadProcessId(hFg, out dummy) : 0;
    uint curTid = GetCurrentThreadId();
    uint targetTid = GetWindowThreadProcessId(hTarget, out dummy);
    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      try { AllowSetForegroundWindow(-1); } catch {}
      if (fgTid != 0 && fgTid != curTid) {
        attachedFg = AttachThreadInput(curTid, fgTid, true);
      }
      if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) {
        attachedTarget = AttachThreadInput(curTid, targetTid, true);
      }
      if (IsIconic(hTarget)) {
        ShowWindow(hTarget, 9);
      } else {
        ShowWindow(hTarget, 5);
      }
      keybd_event(VK_MENU, 0, 0, UIntPtr.Zero);
      keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
      BringWindowToTop(hTarget);
      SetForegroundWindow(hTarget);
    } catch {} finally {
      if (attachedTarget) { try { AttachThreadInput(curTid, targetTid, false); } catch {} }
      if (attachedFg) { try { AttachThreadInput(curTid, fgTid, false); } catch {} }
    }
  }

  public static bool OpenTargetForeground(string rawTarget) {
    if (string.IsNullOrWhiteSpace(rawTarget)) return false;
    string t = rawTarget.Trim();
    if (!t.Contains("://") && !t.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && !t.EndsWith(":", StringComparison.OrdinalIgnoreCase) &&
        (t.StartsWith("www.", StringComparison.OrdinalIgnoreCase) ||
         t.Contains(".com") || t.Contains(".vn") || t.Contains(".org") || t.Contains(".net") || t.Contains(".io") || t.Contains(".ai"))) {
      t = "https://" + t;
    }
    bool isWebUrl = t.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                    t.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
    ReleaseStuckModifiers();
    try { AllowSetForegroundWindow(-1); } catch {}
    bool started = false;
    System.Diagnostics.Process p = null;
    try {
      System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo();
      psi.FileName = t;
      psi.UseShellExecute = true;
      psi.WindowStyle = System.Diagnostics.ProcessWindowStyle.Normal;
      p = System.Diagnostics.Process.Start(psi);
      started = true;
    } catch {
      try {
        System.Diagnostics.ProcessStartInfo expPsi = new System.Diagnostics.ProcessStartInfo();
        expPsi.FileName = "explorer.exe";
        expPsi.Arguments = "\"" + t + "\"";
        expPsi.UseShellExecute = false;
        expPsi.CreateNoWindow = true;
        p = System.Diagnostics.Process.Start(expPsi);
        started = true;
      } catch {}
    }
    if (!started) return false;

    if (isWebUrl) {
      for (int attempt = 0; attempt < 4; attempt++) {
        System.Threading.Thread.Sleep(130);
        IntPtr hBr = FindVisibleBrowserWindow();
        if (hBr != IntPtr.Zero) {
          ForceForegroundWindow(hBr);
          if (GetForegroundWindow() == hBr) break;
        }
      }
    } else if (p != null) {
      for (int attempt = 0; attempt < 4; attempt++) {
        System.Threading.Thread.Sleep(120);
        try {
          p.Refresh();
          if (p.MainWindowHandle != IntPtr.Zero) {
            ForceForegroundWindow(p.MainWindowHandle);
            if (GetForegroundWindow() == p.MainWindowHandle) break;
          }
        } catch { break; }
      }
    }
    return true;
  }

  public static void SendCtrlV(bool sendEnter) {
    const byte VK_CONTROL = 0x11;
    const byte VK_V = 0x56;
    const byte VK_RETURN = 0x0D;
    const uint KEYEVENTF_KEYUP = 0x0002;
    ReleaseStuckModifiers();
    keybd_event(VK_CONTROL, 0, 0, UIntPtr.Zero);
    keybd_event(VK_V, 0, 0, UIntPtr.Zero);
    keybd_event(VK_V, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    if (sendEnter) {
      System.Threading.Thread.Sleep(55);
      keybd_event(VK_RETURN, 0, 0, UIntPtr.Zero);
      keybd_event(VK_RETURN, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }
  }

  private static byte ResolveVirtualKey(string token, out bool extended) {
    extended = false;
    if (string.IsNullOrEmpty(token)) return 0;
    string t = token.Trim().ToLowerInvariant();
    switch (t) {
      case "enter": case "return": return 0x0D;
      case "esc": case "escape": return 0x1B;
      case "tab": return 0x09;
      case "space": case "spacebar": return 0x20;
      case "backspace": case "bksp": return 0x08;
      case "delete": case "del": extended = true; return 0x2E;
      case "insert": case "ins": extended = true; return 0x2D;
      case "up": case "arrowup": extended = true; return 0x26;
      case "down": case "arrowdown": extended = true; return 0x28;
      case "left": case "arrowleft": extended = true; return 0x25;
      case "right": case "arrowright": extended = true; return 0x27;
      case "home": extended = true; return 0x24;
      case "end": extended = true; return 0x23;
      case "pageup": case "pgup": extended = true; return 0x21;
      case "pagedown": case "pgdn": extended = true; return 0x22;
      case "win": case "lwin": case "windows": extended = true; return 0x5B;
      case "printscreen": case "prtsc": extended = true; return 0x2C;
      case "volume_mute": case "volumemute": case "mute": extended = true; return 0xAD;
      case "volume_down": case "volumedown": extended = true; return 0xAE;
      case "volume_up": case "volumeup": extended = true; return 0xAF;
      case "media_next": case "medianext": extended = true; return 0xB0;
      case "media_prev": case "mediaprev": extended = true; return 0xB1;
      case "media_stop": case "mediastop": extended = true; return 0xB2;
      case "media_play_pause": case "mediaplaypause": case "playpause": extended = true; return 0xB3;
      case "f1": return 0x70;
      case "f2": return 0x71;
      case "f3": return 0x72;
      case "f4": return 0x73;
      case "f5": return 0x74;
      case "f6": return 0x75;
      case "f7": return 0x76;
      case "f8": return 0x77;
      case "f9": return 0x78;
      case "f10": return 0x79;
      case "f11": return 0x7A;
      case "f12": return 0x7B;
      case "-": case "minus": return 0xBD;
      case "=": case "plus": return 0xBB;
      case "[": return 0xDB;
      case "]": return 0xDD;
      case "\\": return 0xDC;
      case ";": return 0xBA;
      case "'": return 0xDE;
      case ",": return 0xBC;
      case ".": return 0xBE;
      case "/": return 0xBF;
      case "`": case "~": return 0xC0;
    }
    if (t.Length == 1) {
      char ch = t[0];
      if (ch >= 'a' && ch <= 'z') return (byte)('A' + (ch - 'a'));
      if (ch >= '0' && ch <= '9') return (byte)ch;
    }
    return 0;
  }

  public static void SendKeyChord(string chord) {
    if (string.IsNullOrWhiteSpace(chord)) return;
    const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    const uint KEYEVENTF_KEYUP = 0x0002;
    ReleaseStuckModifiers();

    string[] parts = chord.Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
    List<byte> mods = new List<byte>();
    List<bool> modExt = new List<bool>();
    byte mainVk = 0;
    bool mainExt = false;

    for (int i = 0; i < parts.Length; i++) {
      string p = parts[i].Trim().ToLowerInvariant();
      if (p == "ctrl" || p == "control") { mods.Add(0x11); modExt.Add(false); }
      else if (p == "shift") { mods.Add(0x10); modExt.Add(false); }
      else if (p == "alt" || p == "menu") { mods.Add(0x12); modExt.Add(false); }
      else if (p == "win" || p == "meta" || p == "cmd" || p == "windows") { mods.Add(0x5B); modExt.Add(true); }
      else {
        bool ext;
        byte vk = ResolveVirtualKey(p, out ext);
        if (vk != 0) { mainVk = vk; mainExt = ext; }
      }
    }

    for (int i = 0; i < mods.Count; i++) {
      byte scan = (byte)MapVirtualKey(mods[i], 0);
      uint fl = modExt[i] ? KEYEVENTF_EXTENDEDKEY : 0u;
      keybd_event(mods[i], scan, fl, UIntPtr.Zero);
    }
    if (mainVk != 0) {
      byte mainScan = (byte)MapVirtualKey(mainVk, 0);
      uint downFl = mainExt ? KEYEVENTF_EXTENDEDKEY : 0u;
      uint upFl = (mainExt ? KEYEVENTF_EXTENDEDKEY : 0u) | KEYEVENTF_KEYUP;
      keybd_event(mainVk, mainScan, downFl, UIntPtr.Zero);
      System.Threading.Thread.Sleep(26);
      keybd_event(mainVk, mainScan, upFl, UIntPtr.Zero);
    }
    for (int i = mods.Count - 1; i >= 0; i--) {
      byte scan = (byte)MapVirtualKey(mods[i], 0);
      uint fl = (modExt[i] ? KEYEVENTF_EXTENDEDKEY : 0u) | KEYEVENTF_KEYUP;
      keybd_event(mods[i], scan, fl, UIntPtr.Zero);
    }
  }

  public void Dispose() {
    try { StopVideoStream(); } catch {}
    try { StopRecording(); } catch {}
    if (this.Handle != IntPtr.Zero) this.DestroyHandle();
  }
}

public sealed class SkydiveHttpJob {
  public volatile bool Completed;
  public volatile bool Aborted;
  public int StatusCode;
  public byte[] ResponseBytes;
  public string ErrorMessage;
  public string JobKind;
  public object Tag;
  public DateTime StartedUtc;
  public readonly ConcurrentQueue<string> StreamLines = new ConcurrentQueue<string>();

  public static SkydiveHttpJob StartPost(
    string jobKind,
    string url,
    string token,
    string origin,
    string contentType,
    string voiceMode,
    byte[] body,
    int timeoutMs,
    object tag,
    string[] extraHeaders,
    bool streamNdjson
  ) {
    SkydiveHttpJob job = new SkydiveHttpJob();
    job.JobKind = jobKind ?? "";
    job.Tag = tag;
    job.StartedUtc = DateTime.UtcNow;
    System.Threading.ThreadPool.QueueUserWorkItem(delegate(object state) {
      try {
        System.Net.HttpWebRequest req = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(url);
        req.Method = "POST";
        req.Timeout = timeoutMs;
        req.ReadWriteTimeout = timeoutMs;
        req.Proxy = null;
        req.KeepAlive = true;
        if (streamNdjson) req.Accept = "application/x-ndjson";
        if (!string.IsNullOrEmpty(contentType)) req.ContentType = contentType;
        if (!string.IsNullOrEmpty(token)) req.Headers["X-Skydive-Token"] = token;
        if (!string.IsNullOrEmpty(origin)) req.Headers["Origin"] = origin;
        if (!string.IsNullOrEmpty(voiceMode)) req.Headers["X-Voice-Mode"] = voiceMode;
        if (extraHeaders != null) {
          for (int i = 0; i + 1 < extraHeaders.Length; i += 2) {
            if (!string.IsNullOrEmpty(extraHeaders[i]) && !string.IsNullOrEmpty(extraHeaders[i + 1])) {
              req.Headers[extraHeaders[i]] = extraHeaders[i + 1];
            }
          }
        }
        byte[] payload = body ?? new byte[0];
        req.ContentLength = payload.Length;
        using (Stream reqStream = req.GetRequestStream()) {
          if (payload.Length > 0) reqStream.Write(payload, 0, payload.Length);
        }
        using (System.Net.HttpWebResponse resp = (System.Net.HttpWebResponse)req.GetResponse())
        using (Stream respStream = resp.GetResponseStream()) {
          job.StatusCode = (int)resp.StatusCode;
          if (streamNdjson && respStream != null) {
            using (StreamReader sr = new StreamReader(respStream, Encoding.UTF8)) {
              StringBuilder all = new StringBuilder();
              string line;
              while (!job.Aborted && (line = sr.ReadLine()) != null) {
                string trimmed = line.Trim();
                if (trimmed.Length > 0) {
                  job.StreamLines.Enqueue(trimmed);
                  all.AppendLine(trimmed);
                }
              }
              job.ResponseBytes = Encoding.UTF8.GetBytes(all.ToString());
            }
          } else {
            using (MemoryStream ms = new MemoryStream()) {
              if (respStream != null) respStream.CopyTo(ms);
              job.ResponseBytes = ms.ToArray();
            }
          }
        }
      } catch (System.Net.WebException wex) {
        try {
          if (wex.Response != null) {
            System.Net.HttpWebResponse hresp = wex.Response as System.Net.HttpWebResponse;
            if (hresp != null) job.StatusCode = (int)hresp.StatusCode;
            using (Stream es = wex.Response.GetResponseStream())
            using (MemoryStream ms = new MemoryStream()) {
              if (es != null) es.CopyTo(ms);
              job.ResponseBytes = ms.ToArray();
            }
          }
        } catch {}
        job.ErrorMessage = wex.Message;
      } catch (Exception ex) {
        job.ErrorMessage = ex.Message;
      } finally {
        job.Completed = true;
      }
    });
    return job;
  }
}

public sealed class SkydiveHudPill : Form {
  [DllImport("user32.dll")]
  private static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

  public SkydiveHudPill() {
    this.FormBorderStyle = FormBorderStyle.None;
    this.ShowInTaskbar = false;
    this.TopMost = true;
    this.StartPosition = FormStartPosition.Manual;
    this.DoubleBuffered = true;
  }
  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    try { SetWindowDisplayAffinity(this.Handle, 0x00000011); } catch {}
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= 0x08000088;
      return cp;
    }
  }
}
"@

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
  $bmp = New-Object System.Drawing.Bitmap(32, 32)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  $bgHex = switch ($Mode) {
    'active' { '#0F766E' }
    'warn'   { '#D97706' }
    default  { '#DC2626' }
  }
  $bgColor = [System.Drawing.ColorTranslator]::FromHtml($bgHex)
  $ringBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#0F172A'))
  $fillBrush = New-Object System.Drawing.SolidBrush($bgColor)
  $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  $font = New-Object System.Drawing.Font('Segoe UI', 14, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)

  $g.FillEllipse($ringBrush, 1, 1, 30, 30)
  $g.FillEllipse($fillBrush, 3, 3, 26, 26)
  $sf = New-Object System.Drawing.StringFormat
  $sf.Alignment = [System.Drawing.StringAlignment]::Center
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $rect = New-Object System.Drawing.RectangleF(0, 1, 32, 31)
  $g.DrawString('S', $font, $textBrush, $rect, $sf)

  $hIcon = $bmp.GetHicon()
  $icon = [System.Drawing.Icon]::FromHandle($hIcon).Clone()
  [SkydiveTrayIcon]::DestroyIcon($hIcon) | Out-Null

  $sf.Dispose(); $font.Dispose(); $textBrush.Dispose(); $fillBrush.Dispose(); $ringBrush.Dispose(); $g.Dispose(); $bmp.Dispose()
  return $icon
}

function Get-AgentStatus {
  try {
    $req = [System.Net.HttpWebRequest]::Create("$baseUrl/api/status")
    $req.Timeout = 1500
    $req.ReadWriteTimeout = 1500
    $req.Proxy = $null
    $req.Method = 'GET'
    $resp = $req.GetResponse()
    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    $raw = $sr.ReadToEnd()
    $sr.Close(); $resp.Close()
    return ($raw | ConvertFrom-Json)
  } catch {
    return $null
  }
}

$script:cachedToken = $null
$script:cachedInstanceId = $null

function Get-ControlToken([switch]$Force) {
  if (-not $Force -and $script:cachedToken) {
    return $script:cachedToken
  }
  try {
    $req = [System.Net.HttpWebRequest]::Create("$baseUrl/")
    $req.Timeout = 2000
    $req.Proxy = $null
    $req.Method = 'GET'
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

function Invoke-AgentApi([string]$Path, [hashtable]$Body = @{}) {
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    $token = Get-ControlToken -Force:($attempt -gt 0)
    if (-not $token) { return $false }
    try {
      $json = ($Body | ConvertTo-Json -Compress)
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
      $req = [System.Net.HttpWebRequest]::Create("$baseUrl$Path")
      $req.Method = 'POST'
      $req.Timeout = 4000
      $req.Proxy = $null
      $req.ContentType = 'application/json'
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

Ensure-BackendServer

$icons = @{
  active  = New-StatusIcon 'active'
  warn    = New-StatusIcon 'warn'
  offline = New-StatusIcon 'offline'
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $icons.offline
$notify.Text = 'Skydive Desktop Agent - Đang khởi động...'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miHeader = New-Object System.Windows.Forms.ToolStripMenuItem('Skydive Agent: Đang khởi động...')
$miHeader.Enabled = $false

$miOpen = New-Object System.Windows.Forms.ToolStripMenuItem("Mở Bảng điều khiển (:$Port)")
$miOpen.Font = New-Object System.Drawing.Font($miOpen.Font, [System.Drawing.FontStyle]::Bold)
$miOpen.Add_Click({ Start-Process "$baseUrl/" })

$script:HOTKEY_ID_MAIN = 9201
$script:HOTKEY_ID_ESC  = 9202
$script:hotkeyEnabled       = $true
$script:hotkeyPreset        = 'F9'
$script:voiceMode           = 'agent'
$script:voiceAutoEnter      = $false
$script:registeredHotkeySig = ''
$script:voiceBusy           = $false
$script:voiceTargetHwnd     = [IntPtr]::Zero
$script:voiceRecStartedAt   = [DateTime]::UtcNow

$script:agentLiveOpen          = $false
$script:agentStepBusy          = $false
$script:agentAbortRequested    = $false
$script:agentContinuous        = $false
$script:autopilotForceMode     = $false
$script:baseAutopilotGoal      = ''
$script:currentAutopilotStep   = 0
$script:consecutiveAgentErrors = 0
$script:pendingHttpJob         = $null
$script:speculativeHttpJob     = $null
$script:bargeInHttpJob         = $null
$script:screenRing             = New-Object System.Collections.Generic.List[object]
$script:agentHistory           = New-Object System.Collections.Generic.List[string]
$script:recentAgentReplies     = New-Object System.Collections.Generic.List[string]
$script:agentSubgoals          = @()
$script:settleTimer            = $null
$script:miAutopilotForce       = $null

function Test-StopAutopilotText([string]$Text) {
  $t = ([string]$Text).Trim()
  if (-not $t -or ($t -match '\bnhạc\b')) { return $false }
  return ($t -match '^(?i)(?:(?:alo|ê|ok|oke|rồi|thôi)\s*,?\s*)*(?:dừng(?:\s+lại)?|ngừng(?:\s+lại|\s+chơi|\s+thao\s+tác)?|thôi(?:\s+đi|\s+nha|\s+nhé|\s+khỏi|\s+nghỉ|\s+dừng|\s+đừng\s+(?:chơi|làm|bấm)\s+nữa)?|nghỉ(?:\s+đi|\s+nha|\s+tay|\s+chơi)?|đừng\s+(?:chơi|bấm|làm)\s+nữa|tắt\s+auto(?:pilot)?|tắt\s+chế\s+độ\s+liên\s+tục|đủ\s+rồi|stop(?:\s+playing|\s+now|\s+autopilot)?|pause|cancel|abort)(?:\s+(?:đi|nha|nhé|cho\s+tao|liền|ngay))?[\s.,!?]*$')
}

function Test-ContinuousAutopilotText([string]$Text) {
  $t = ([string]$Text).Trim()
  if (-not $t -or (Test-StopAutopilotText $t)) { return $false }
  return ($t -match '(?i)\b(?:chơi\s+(?:game|tiếp|liên\s+tục|đi|luôn|hết\s+trận|cho\s+tao|giúp\s+tao|tft|đấu\s+trường)|tự\s+(?:chơi|đánh|thao\s+tác|chạy|hoạt\s+động)|đánh\s+(?:tiếp|hết\s+trận|trận\s+này)|leo\s+rank|top\s*[1234]|đừng\s+afk|\bafk\b|liên\s+tục|treo\s+máy|canh\s+(?:màn\s+hình|trận|game|cho\s+tới)|theo\s+dõi\s+liên\s+tục|(?:làm|chạy|chơi|bấm|canh)\s+cho\s+(?:tới|đến)\s+khi|đừng\s+(?:dừng|nghỉ|ngừng)|autopilot|auto[\s-]*play|keep\s+(?:playing|going|running)|play\s+(?:the\s+game|continuously))\b')
}

$script:voicePill = New-Object SkydiveHudPill
$script:voicePill.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#10211C')
$script:voicePill.Size = New-Object System.Drawing.Size(640, 44)

$script:pillDot = New-Object System.Windows.Forms.Panel
$script:pillDot.Size = New-Object System.Drawing.Size(10, 10)
$script:pillDot.Location = New-Object System.Drawing.Point(15, 17)
$script:pillDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#10B981')

$script:pillTitle = New-Object System.Windows.Forms.Label
$script:pillTitle.Location = New-Object System.Drawing.Point(33, 12)
$script:pillTitle.Size = New-Object System.Drawing.Size(424, 20)
$script:pillTitle.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#F2F4EF')
$script:pillTitle.Font = New-Object System.Drawing.Font('Segoe UI', 9.0, [System.Drawing.FontStyle]::Bold)
$script:pillTitle.Text = 'Skydive Desktop Agent'

$script:pillAuto = New-Object System.Windows.Forms.Label
$script:pillAuto.Location = New-Object System.Drawing.Point(464, 9)
$script:pillAuto.Size = New-Object System.Drawing.Size(60, 26)
$script:pillAuto.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$script:pillAuto.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#CBD5E1')
$script:pillAuto.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#1E293B')
$script:pillAuto.Font = New-Object System.Drawing.Font('Segoe UI', 8.0, [System.Drawing.FontStyle]::Bold)
$script:pillAuto.Cursor = [System.Windows.Forms.Cursors]::Hand
$script:pillAuto.Text = 'Auto'

$script:pillRunNow = New-Object System.Windows.Forms.Label
$script:pillRunNow.Location = New-Object System.Drawing.Point(529, 9)
$script:pillRunNow.Size = New-Object System.Drawing.Size(48, 26)
$script:pillRunNow.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$script:pillRunNow.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#FEF3C7')
$script:pillRunNow.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#78350F')
$script:pillRunNow.Font = New-Object System.Drawing.Font('Segoe UI', 8.25, [System.Drawing.FontStyle]::Bold)
$script:pillRunNow.Cursor = [System.Windows.Forms.Cursors]::Hand
$script:pillRunNow.Text = 'Chạy'
$script:pillRunNow.Visible = $false

$script:pillClose = New-Object System.Windows.Forms.Label
$script:pillClose.Location = New-Object System.Drawing.Point(582, 9)
$script:pillClose.Size = New-Object System.Drawing.Size(48, 26)
$script:pillClose.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$script:pillClose.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#A7F3D0')
$script:pillClose.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#1B372E')
$script:pillClose.Font = New-Object System.Drawing.Font('Segoe UI', 8.5, [System.Drawing.FontStyle]::Bold)
$script:pillClose.Cursor = [System.Windows.Forms.Cursors]::Hand
$script:pillClose.Text = 'Đóng'

$script:pillBody = New-Object System.Windows.Forms.Label
$script:pillBody.Location = New-Object System.Drawing.Point(15, 42)
$script:pillBody.Size = New-Object System.Drawing.Size(610, 122)
$script:pillBody.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#E2E8F0')
$script:pillBody.Font = New-Object System.Drawing.Font('Segoe UI', 8.9, [System.Drawing.FontStyle]::Regular)
$script:pillBody.Visible = $false

$script:voicePill.Controls.AddRange(@($script:pillDot, $script:pillTitle, $script:pillAuto, $script:pillRunNow, $script:pillClose, $script:pillBody))
$script:voicePill.Add_Paint({
  param($s, $e)
  $pen = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml('#285446'), 1)
  $e.Graphics.DrawRectangle($pen, 0, 0, $s.Width - 1, $s.Height - 1)
  $pen.Dispose()
})

$script:pillHideTimer = New-Object System.Windows.Forms.Timer
$script:pillHideTimer.Add_Tick({
  $script:pillHideTimer.Stop()
  if (-not $script:agentLiveOpen -and -not $script:voiceNative.IsRecording -and -not $script:voiceBusy) {
    $script:voicePill.Hide()
  }
})

$script:screenStreamTimer = New-Object System.Windows.Forms.Timer
$script:screenStreamTimer.Interval = 500
$script:screenStreamTimer.Add_Tick({
  if (-not $script:agentLiveOpen) {
    $script:screenStreamTimer.Stop()
    [SkydiveNative]::StopVideoStream()
    return
  }
  [SkydiveNative]::StartVideoStream(24)
})

function Get-WavDurationSec([byte[]]$WavBytes) {
  if (-not $WavBytes -or $WavBytes.Length -le 44) { return 0.4 }
  $bps = 32000.0
  try {
    $hdrBps = [BitConverter]::ToInt32($WavBytes, 28)
    if ($hdrBps -ge 8000 -and $hdrBps -le 192000) { $bps = [double]$hdrBps }
  } catch {}
  return [Math]::Round([Math]::Max(0.3, ($WavBytes.Length - 44) / $bps), 1)
}

function Get-RollingAgentFrames([switch]$ForceFresh, [switch]$IncludeUiaAndCrop) {
  $latest = [SkydiveNative]::ConsumePrewarmedOrCapture([bool]$IncludeUiaAndCrop, [bool]$IncludeUiaAndCrop)
  $framesOut = @()
  if ($latest -and $latest.LumaSig) {
    $deltaUrl = [SkydiveNative]::GetMotionDeltaFrameDataUrl($latest.LumaSig, 10)
    if ($deltaUrl) { $framesOut += [string]$deltaUrl }
  }
  if ($latest -and $latest.DataUrl) {
    $framesOut += [string]$latest.DataUrl
  }
  return @{
    Frames = $framesOut
    Latest = $latest
  }
}

function Sync-PillAutoBadge {
  $isAutoOn = ($script:agentContinuous -or $script:autopilotForceMode)
  $script:pillAuto.Visible = ($script:voiceMode -eq 'agent')
  if ($script:agentContinuous -and $script:agentStepBusy) {
    $script:pillAuto.Text = 'AUTO:ON'
    $script:pillAuto.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#065F46')
    $script:pillAuto.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#ECFDF5')
  } elseif ($isAutoOn) {
    $script:pillAuto.Text = 'Auto:BẬT'
    $script:pillAuto.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#065F46')
    $script:pillAuto.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#A7F3D0')
  } else {
    $script:pillAuto.Text = 'Auto'
    $script:pillAuto.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#1E293B')
    $script:pillAuto.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#CBD5E1')
  }
  if ($null -ne $script:miAutopilotForce) {
    $script:miAutopilotForce.Checked = [bool]$script:autopilotForceMode
  }
}

function Show-VoicePill([string]$Headline, [string]$DotHex = '#10B981', [string]$DetailBody = '', [int]$AutoHideMs = 0) {
  $script:pillHideTimer.Stop()
  $script:pillDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml($DotHex)
  $script:pillTitle.Text = $Headline
  Sync-PillAutoBadge
  $showRunBtn = ($script:agentLiveOpen -and $script:voiceNative.IsRecording -and -not $script:agentStepBusy)
  $script:pillRunNow.Visible = $showRunBtn
  $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $pillW = 640
  if ($showRunBtn) {
    $script:pillAuto.Location = New-Object System.Drawing.Point(463, 9)
    $script:pillRunNow.Location = New-Object System.Drawing.Point(528, 9)
    $script:pillClose.Location = New-Object System.Drawing.Point(581, 9)
    $titleW = 424
  } else {
    $script:pillAuto.Location = New-Object System.Drawing.Point(516, 9)
    $script:pillClose.Location = New-Object System.Drawing.Point(581, 9)
    $titleW = 476
  }
  if ($DetailBody -and $DetailBody.Length -gt 0) {
    $script:voicePill.Size = New-Object System.Drawing.Size($pillW, 176)
    $script:pillTitle.Size = New-Object System.Drawing.Size($titleW, 20)
    $script:pillClose.Text = if ($script:agentStepBusy) { 'Dừng' } elseif ($script:agentLiveOpen) { 'Tắt' } else { 'Đóng' }
    $script:pillBody.Size = New-Object System.Drawing.Size(610, 122)
    $script:pillBody.Text = $DetailBody
    $script:pillBody.Visible = $true
  } else {
    $script:voicePill.Size = New-Object System.Drawing.Size($pillW, 44)
    $script:pillTitle.Size = New-Object System.Drawing.Size($titleW, 20)
    $script:pillClose.Text = if ($script:agentStepBusy) { 'Dừng' } elseif ($script:agentLiveOpen) { 'Tắt' } elseif ($script:voiceNative.IsRecording) { 'Xong' } else { 'Đóng' }
    $script:pillBody.Visible = $false
  }
  $x = [int]($wa.Left + [Math]::Max(12, ($wa.Width - $script:voicePill.Width) / 2))
  $y = [int]($wa.Bottom - $script:voicePill.Height - 22)
  $script:voicePill.Location = New-Object System.Drawing.Point($x, $y)
  if (-not $script:voicePill.Visible) { $script:voicePill.Show() }
  $script:voicePill.Invalidate()
  if ($AutoHideMs -gt 0 -and -not $script:agentLiveOpen) {
    $script:pillHideTimer.Interval = $AutoHideMs
    $script:pillHideTimer.Start()
  }
}

function Stop-SettleTimer {
  if ($script:settleTimer) {
    try { $script:settleTimer.Stop(); $script:settleTimer.Dispose() } catch {}
    $script:settleTimer = $null
  }
}

# B4 + B5 + Autopilot: Adaptive Screen-Settle Gate + Non-Blocking Combat/Wait Timer + Post-Action Verification!
function Start-AdaptiveSettleAndNextStep(
  [string]$Goal,
  [int]$CompletedStep,
  $PreSnap,
  [string]$ExecSummary,
  [bool]$HadOpenAction,
  [bool]$HadTypeAction,
  [int]$PlannedWaitMs = 0
) {
  Stop-SettleTimer
  $minWaitMs = if ($PlannedWaitMs -gt 0) { $PlannedWaitMs } elseif ($HadOpenAction) { 420 } else { 110 }
  $maxWaitMs = if ($PlannedWaitMs -gt 0) { [Math]::Max($PlannedWaitMs + 220, 1800) } elseif ($HadOpenAction) { 2900 } else { 1600 }

  $stTimer = New-Object System.Windows.Forms.Timer
  $stTimer.Interval = 45
  $stTimer.Tag = @{
    Goal          = $Goal
    CompletedStep = $CompletedStep
    NextStep      = ($CompletedStep + 1)
    PreSig        = $(if ($PreSnap) { $PreSnap.LumaSig } else { $null })
    PreTitle      = $(if ($PreSnap) { [string]$PreSnap.ActiveWindowTitle } else { '' })
    PrevTickSig   = $(if ($PreSnap) { $PreSnap.LumaSig } else { $null })
    StableTicks   = 0
    ChangedOnce   = $false
    StartedUtc    = [DateTime]::UtcNow
    MinWaitMs     = $minWaitMs
    MaxWaitMs     = $maxWaitMs
    PlannedWaitMs = $PlannedWaitMs
    ExecSummary   = $ExecSummary
    HadOpen       = $HadOpenAction
    HadType       = $HadTypeAction
  }

  $stTimer.Add_Tick({
    param($ts, $te)
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
      Stop-SettleTimer
      if ($script:agentLiveOpen) { Start-LiveAgentListening 'Đã dừng thao tác hiện tại - Sẵn sàng nghe lệnh mới.' }
      return
    }
    # Hold advancing while Voice Barge-In STT is finishing so spoken stop/steer takes effect first!
    if ($null -ne $script:bargeInHttpJob -and -not $script:bargeInHttpJob.Completed) {
      $script:pillTitle.Text = 'Đang nhận diện lệnh giọng nói chen ngang Autopilot...'
      return
    }
    $ctx = $ts.Tag
    $elapsed = ([DateTime]::UtcNow - $ctx.StartedUtc).TotalMilliseconds
    # Read latest 24-FPS native video ring probe in 0.01ms without UI-thread screen capture or JPEG encode!
    $probe = [SkydiveNative]::GetLatestVideoProbe()
    $diffFromPre = 0
    $diffFromPrev = 0
    if ($probe -and $probe.CaptureOk) {
      if ($ctx.PreSig) { $diffFromPre = [SkydiveNative]::ComputeFrameDiff($ctx.PreSig, $probe.LumaSig) }
      if ($ctx.PrevTickSig) { $diffFromPrev = [SkydiveNative]::ComputeFrameDiff($ctx.PrevTickSig, $probe.LumaSig) }
      $ctx.PrevTickSig = $probe.LumaSig
      if ($diffFromPre -ge 3 -or ($probe.ActiveWindowTitle -ne $ctx.PreTitle)) {
        $ctx.ChangedOnce = $true
      }
      if ($diffFromPrev -le 2) {
        $ctx.StableTicks = [int]$ctx.StableTicks + 1
      } else {
        $ctx.StableTicks = 0
      }
    }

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
        $bargeHint = if ($script:voiceNative.HasSpoken) { ' [Đang nghe bạn nói...]' } else { '' }
        $script:pillTitle.Text = "AUTOPILOT Nhịp $($ctx.CompletedStep)$bargeHint | Canh màn hình (${waitSec}s) - Nói/Esc để dừng"
      } else {
        $script:pillTitle.Text = "Chờ giao diện ổn định trước Bước $($ctx.NextStep) (${waitSec}s)..."
      }
      return
    }

    Stop-SettleTimer
    $focusDiag = [SkydiveNative]::GetInputFocusDiagnostics()
    $winNow = if ($focusDiag.WindowTitle) { $focusDiag.WindowTitle } else { '' }
    $winShort = if ($winNow.Length -gt 52) { $winNow.Substring(0, 52) + '...' } else { $winNow }
    $verifyMsg = ''
    if ([int]$ctx.PlannedWaitMs -ge 500 -and $ctx.ExecSummary -match '^wait\(') {
      $verifyMsg = "Sau B$($ctx.CompletedStep) ($($ctx.ExecSummary)): Đã chờ quan sát xong (diff=$diffFromPre, cửa sổ='$winShort')."
    } elseif (-not $ctx.ChangedOnce -and $diffFromPre -eq 0 -and -not $ctx.HadType) {
      $verifyMsg = "CẢNH BÁO sau B$($ctx.CompletedStep) ($($ctx.ExecSummary)): Giao diện CHƯA thay đổi (diff=0), focus=$($focusDiag.FocusRole), cửa sổ='$winShort' -> thao tác trước có thể bấm trượt hoặc chưa kích hoạt nút, hãy ưu tiên chọn [#ID] khác hoặc chỉnh tọa độ."
    } else {
      $caretStr = if ($focusDiag.HasCaret) { 'có con trỏ nhập' } else { 'không có caret' }
      $verifyMsg = "Sau B$($ctx.CompletedStep) ($($ctx.ExecSummary)): Giao diện đã cập nhật (diff=$diffFromPre, focus=$($focusDiag.FocusRole), $caretStr, cửa sổ='$winShort')."
    }

    Invoke-LiveAgentStep -Goal ([string]$ctx.Goal) -Step ([int]$ctx.NextStep) -VerificationNote $verifyMsg
  })

  $script:settleTimer = $stTimer
  $stTimer.Start()
}

function Drain-StreamingAgentJobLines($Job) {
  $tag = $Job.Tag
  $line = $null
  while ($Job.StreamLines.TryDequeue([ref]$line)) {
    if (-not $line) { continue }
    try {
      $ev = $line | ConvertFrom-Json
      if (-not $ev) { continue }
      if ($ev.type -eq 'early_action' -and $ev.action -and -not $script:agentAbortRequested -and $script:agentLiveOpen) {
        $stepLbl = if ($script:agentContinuous) { "AUTOPILOT Nhịp $($tag.Step)" } else { "Bước $($tag.Step)" }
        Show-VoicePill "Thực thi sớm trên Stream ($stepLbl)..." '#10B981' "Đã nghe: `"$($tag.Goal)`"" 0
        [System.Windows.Forms.Application]::DoEvents()
        $ew = 0
        $sum = Invoke-Win32AgentActions @($ev.action) $tag.UiMarkMap ([ref]$ew)
        if ($ew -gt [int]$tag.PlannedWaitMs) { $tag.PlannedWaitMs = $ew }
        $tag.EarlyCount = [int]$tag.EarlyCount + 1
        if ($sum) {
          $tag.EarlySummaries.Add($sum)
          if ($ev.action.kind -eq 'open') { $tag.HadOpen = $true }
          if ($ev.action.kind -eq 'type' -or $ev.action.kind -eq 'type_enter') { $tag.HadType = $true }
        }
      } elseif ($ev.type -eq 'plan_done' -or $ev.type -eq 'plan_error') {
        $tag.FinalEvent = $ev
      }
    } catch {}
  }
}

function Complete-PendingHttpJob($Job) {
  $kind = [string]$Job.JobKind
  $tag = $Job.Tag

  if ($kind -eq 'transcribe_agent' -or $kind -eq 'transcribe_agent_spec') {
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
      if ($script:agentLiveOpen) { Start-LiveAgentListening '' }
      return
    }
    if ($Job.StatusCode -ne 200 -or -not $Job.ResponseBytes -or $Job.ResponseBytes.Length -eq 0) {
      $script:cachedToken = $null
      $errMsg = 'Lỗi nhận diện giọng nói - Kiểm tra API Key hoặc codex login.'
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
      if (Test-StopAutopilotText $txt) {
        $script:agentContinuous = $false
        $script:baseAutopilotGoal = ''
        Start-LiveAgentListening "Đã dừng chế độ tự hành liên tục: `"$txt`""
        return
      }
      # Zero-Hop Inline instantPlan execution directly from /transcribe (<3ms, 0 second HTTP call!)
      if ($res.instantPlan -and $res.instantPlan.ok -eq $true) {
        $ip = $res.instantPlan
        if ($ip.stopAutopilot -eq $true) {
          $script:agentContinuous = $false
          $script:baseAutopilotGoal = ''
          Start-LiveAgentListening "Đã dừng Autopilot tức thì: `"$txt`""
          return
        }
        $ipReply = if ($ip.reply) { ([string]$ip.reply).Trim() } else { "Đã thực hiện nhanh: $txt" }
        if ($ip.subgoals) { $script:agentSubgoals = @($ip.subgoals) }
        $ipActs = if ($ip.actions) { @($ip.actions) } else { @() }
        $hadOpenIp = $false
        $hadTypeIp = $false
        $ipSum = ''
        if ($ipActs.Count -gt 0) {
          Show-VoicePill "Thực thi Zero-Hop (<3ms): $txt" '#10B981' $ipReply 0
          [System.Windows.Forms.Application]::DoEvents()
          foreach ($ia in $ipActs) {
            if ($ia.kind -eq 'open') { $hadOpenIp = $true }
            if ($ia.kind -eq 'type' -or $ia.kind -eq 'type_enter') { $hadTypeIp = $true }
          }
          $ipWait = 0
          $ipSum = Invoke-Win32AgentActions $ipActs $null ([ref]$ipWait)
          if ($ipSum) { $script:agentHistory.Add("B1: $ipSum") }
        }
        if ($ip.done -eq $false) {
          $preProbe = if ($tag -and $tag.FramePack -and $tag.FramePack.Latest) { $tag.FramePack.Latest } else { [SkydiveNative]::GetLatestVideoProbe() }
          Start-AdaptiveSettleAndNextStep -Goal $txt -CompletedStep 1 -PreSnap $preProbe -ExecSummary $ipSum -HadOpenAction $hadOpenIp -HadTypeAction $hadTypeIp -PlannedWaitMs 0
          return
        }
        Update-TrayState
        $script:voiceNative.CooldownMs = 450
        Start-LiveAgentListening "Đã nghe: `"$txt`"`r`n$ipReply"
        return
      }
      $wantAuto = ([bool]$script:autopilotForceMode) -or (Test-ContinuousAutopilotText $txt)
      $script:agentContinuous = $wantAuto
      $script:baseAutopilotGoal = if ($wantAuto) { $txt } else { '' }
      $script:currentAutopilotStep = 1
      if ($wantAuto -and -not $script:voiceNative.IsRecording) {
        $script:voiceNative.VadAutoStopEnabled = $true
        $script:voiceNative.CooldownMs = 600
        [void]$script:voiceNative.StartRecording()
      }
      $fromSpec = ($kind -eq 'transcribe_agent_spec')
      $audSec = if ($tag -and $tag.AudioSec) { [double]$tag.AudioSec } elseif ($res.audioSec) { [double]$res.audioSec } else { 0.0 }
      Invoke-LiveAgentStep -Goal $txt -Step 1 -InitialFramePack $tag.FramePack -FromSpeculative:$fromSpec -AudioSec $audSec
    } catch {
      Start-LiveAgentListening 'Không đọc được văn bản giọng nói - Đang tiếp tục nghe...'
    }
    return
  }

  if ($kind -eq 'agent_step') {
    Drain-StreamingAgentJobLines $Job
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
      if ($script:agentLiveOpen) { Start-LiveAgentListening 'Đã dừng thao tác hiện tại - Sẵn sàng nghe lệnh mới.' }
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
      $errDetail = 'Lỗi kết nối Skydive Agent - Đã mở lại Mic chờ lệnh mới.'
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
      $plan = $tag.FinalEvent
      if (-not $plan -and $Job.ResponseBytes -and $Job.ResponseBytes.Length -gt 0) {
        $rawResp = ([System.Text.Encoding]::UTF8.GetString($Job.ResponseBytes)).Trim()
        $lastLine = ($rawResp -split '\r?\n' | Where-Object { $_.Trim().Length -gt 0 } | Select-Object -Last 1)
        if ($lastLine) { $plan = $lastLine | ConvertFrom-Json }
      }
      if (-not $plan -or -not $plan.ok) {
        if ($script:agentContinuous -and $script:consecutiveAgentErrors -lt 4) {
          $script:consecutiveAgentErrors = [int]$script:consecutiveAgentErrors + 1
          Start-AdaptiveSettleAndNextStep -Goal ([string]$tag.Goal) -CompletedStep ([Math]::Max(0, [int]$tag.Step - 1)) -PreSnap $tag.PreSnap -ExecSummary 'wait(2200ms)' -HadOpenAction $false -HadTypeAction $false -PlannedWaitMs 2200
          return
        }
        $script:agentContinuous = $false
        $errTxt = if ($plan -and $plan.error) { [string]$plan.error } else { 'Không phân tích được màn hình.' }
        Start-LiveAgentListening $errTxt
        return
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
      $acts = if ($plan.actions) { @($plan.actions) } else { @() }
      $alreadyRan = [int]$tag.EarlyCount

      $remActs = @()
      if ($acts.Count -gt $alreadyRan) {
        for ($idx = $alreadyRan; $idx -lt $acts.Count; $idx++) {
          $remActs += $acts[$idx]
        }
      }

      $allExecParts = New-Object System.Collections.Generic.List[string]
      foreach ($es in $tag.EarlySummaries) { $allExecParts.Add($es) }
      $plannedWait = [int]$tag.PlannedWaitMs

      if ($remActs.Count -gt 0) {
        if ($alreadyRan -gt 0 -and $plannedWait -gt 0) {
          Start-Sleep -Milliseconds ([Math]::Min(500, $plannedWait))
          $plannedWait = 0
        }
        $stepHeader = if ($script:agentContinuous) { "AUTOPILOT Nhịp $curStep" } else { "Bước $curStep" }
        Show-VoicePill "Đang thao tác trên máy ($stepHeader)..." '#10B981' $(if ($replyTxt) { $replyTxt } else { "Đã nghe: $curGoal" }) 0
        [System.Windows.Forms.Application]::DoEvents()
        foreach ($ra in $remActs) {
          if ($ra.kind -eq 'open') { $tag.HadOpen = $true }
          if ($ra.kind -eq 'type' -or $ra.kind -eq 'type_enter') { $tag.HadType = $true }
        }
        $rw = 0
        $remSum = Invoke-Win32AgentActions $remActs $tag.UiMarkMap ([ref]$rw)
        if ($rw -gt $plannedWait) { $plannedWait = $rw }
        if ($remSum) { $allExecParts.Add($remSum) }
      } elseif ($replyTxt -and $script:agentContinuous) {
        Show-VoicePill "AUTOPILOT Nhịp $curStep | Đang quan sát..." '#10B981' $replyTxt 0
      }

      $combinedSum = ($allExecParts -join ', ')
      if ($combinedSum) {
        $script:agentHistory.Add("B${curStep}: $combinedSum")
        $maxHist = if ($script:agentContinuous) { 6 } else { 8 }
        while ($script:agentHistory.Count -gt $maxHist) { $script:agentHistory.RemoveAt(0) }
      }
      if ($replyTxt) {
        $shortRep = if ($replyTxt.Length -gt 140) { $replyTxt.Substring(0, 140) + '...' } else { $replyTxt }
        $script:recentAgentReplies.Add("Nhịp ${curStep}: $shortRep")
        while ($script:recentAgentReplies.Count -gt 3) { $script:recentAgentReplies.RemoveAt(0) }
      }

      if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
        if ($script:agentLiveOpen) { Start-LiveAgentListening 'Đã dừng thao tác hiện tại - Sẵn sàng nghe lệnh mới.' }
        return
      }

      $maxStepCap = if ($script:agentContinuous) { 240 } else { 6 }
      $isDone = if ($script:agentContinuous) {
        ($plan.done -eq $true) -or ($curStep -ge $maxStepCap)
      } else {
        ($plan.done -eq $true) -or ($acts.Count -eq 0) -or ($curStep -ge $maxStepCap)
      }
      if (-not $isDone) {
        if ($script:agentContinuous -and -not $script:voiceNative.IsRecording) {
          $script:voiceNative.VadAutoStopEnabled = $true
          $script:voiceNative.CooldownMs = 550
          [void]$script:voiceNative.StartRecording()
        }
        Start-AdaptiveSettleAndNextStep -Goal $curGoal -CompletedStep $curStep -PreSnap $tag.PreSnap -ExecSummary $combinedSum -HadOpenAction ([bool]$tag.HadOpen) -HadTypeAction ([bool]$tag.HadType) -PlannedWaitMs $plannedWait
      } else {
        $script:agentContinuous = $false
        $script:baseAutopilotGoal = ''
        Update-TrayState
        $script:voiceNative.CooldownMs = 500
        $finalNote = if ($replyTxt) { "Đã nghe: `"$curGoal`"`r`n$replyTxt" } else { "Đã thực hiện xong: $curGoal" }
        try { if ($replyTxt) { [System.Windows.Forms.Clipboard]::SetText($replyTxt) } } catch {}
        Start-LiveAgentListening $finalNote
      }
    } catch {
      Start-LiveAgentListening 'Không đọc được kết quả Skydive Agent - Đang tiếp tục nghe...'
    }
    return
  }

  if ($kind -eq 'transcribe_classic') {
    $script:voiceBusy = $false
    $script:recClockTimer.Stop()
    if ($Job.StatusCode -ne 200 -or -not $Job.ResponseBytes -or $Job.ResponseBytes.Length -eq 0) {
      $script:cachedToken = $null
      Show-VoicePill 'Lỗi dịch giọng nói - Kiểm tra cấu hình Provider' '#EF4444' '' 2800
      return
    }
    try {
      $rawJson = [System.Text.Encoding]::UTF8.GetString($Job.ResponseBytes)
      $res = $rawJson | ConvertFrom-Json
      $txt = if ($res.text) { ([string]$res.text).Trim() } else { '' }
      if (-not $txt) {
        Show-VoicePill 'Không nghe rõ tiếng nói trong đoạn thu' '#F59E0B' '' 1900
        return
      }
      if ($res.mode -eq 'ask' -and $res.reply) {
        $ans = ([string]$res.reply).Trim()
        try { [System.Windows.Forms.Clipboard]::SetText($ans) } catch {}
        Show-VoicePill "Trả lời (đã copy): $txt" '#10B981' $ans 16000
      } else {
        $prevClip = $null
        try {
          if ([System.Windows.Forms.Clipboard]::ContainsText()) {
            $prevClip = [System.Windows.Forms.Clipboard]::GetText()
          }
        } catch {}
        [System.Windows.Forms.Clipboard]::SetText($txt)
        if ($script:voiceTargetHwnd -ne [IntPtr]::Zero) {
          try { [void][SkydiveNative]::SetForegroundWindow($script:voiceTargetHwnd) } catch {}
          Start-Sleep -Milliseconds 35
        }
        [SkydiveNative]::SendCtrlV([bool]$script:voiceAutoEnter)
        $preview = if ($txt.Length -gt 44) { $txt.Substring(0, 44) + '...' } else { $txt }
        Show-VoicePill "Đã dán: $preview" '#10B981' '' 1700
        if ($null -ne $prevClip -and $prevClip.Length -gt 0) {
          $restoreTimer = New-Object System.Windows.Forms.Timer
          $restoreTimer.Interval = 480
          $restoreTimer.Tag = $prevClip
          $restoreTimer.Add_Tick({
            param($ts, $te)
            $ts.Stop()
            try { [System.Windows.Forms.Clipboard]::SetText([string]$ts.Tag) } catch {}
            $ts.Dispose()
          })
          $restoreTimer.Start()
        }
      }
      Update-TrayState
    } catch {
      Show-VoicePill 'Không đọc được phản hồi dịch giọng nói' '#EF4444' '' 2400
    }
  }
}

$script:recClockTimer = New-Object System.Windows.Forms.Timer
$script:recClockTimer.Interval = 32
$script:recClockTimer.Add_Tick({
  # Parallel Voice Barge-In completion handler while Continuous Autopilot is running!
  if ($null -ne $script:bargeInHttpJob) {
    if ($script:bargeInHttpJob.Completed) {
      $bJob = $script:bargeInHttpJob
      $script:bargeInHttpJob = $null
      if ($script:agentLiveOpen -and $bJob.StatusCode -eq 200 -and $bJob.ResponseBytes -and $bJob.ResponseBytes.Length -gt 0) {
        try {
          $bRes = ([System.Text.Encoding]::UTF8.GetString($bJob.ResponseBytes)) | ConvertFrom-Json
          $bTxt = if ($bRes.text) { ([string]$bRes.text).Trim() } else { '' }
          $bClean = ($bTxt -replace '[\s\.\,\!\?\-]+', '')
          if ($bClean.Length -ge 2) {
            if (Test-StopAutopilotText $bTxt) {
              $script:agentContinuous = $false
              $script:baseAutopilotGoal = ''
              $script:agentAbortRequested = $true
              Stop-SettleTimer
              if ($script:pendingHttpJob) { $script:pendingHttpJob.Aborted = $true; $script:pendingHttpJob = $null }
              Start-LiveAgentListening "Đã dừng Autopilot theo lệnh giọng nói: `"$bTxt`""
              return
            } else {
              # Live tactical steering mid-Autopilot!
              Stop-SettleTimer
              if ($script:pendingHttpJob) { $script:pendingHttpJob.Aborted = $true; $script:pendingHttpJob = $null }
              $script:agentContinuous = $true
              $baseG = if ($script:baseAutopilotGoal) { $script:baseAutopilotGoal } else { $bTxt }
              if (-not $script:baseAutopilotGoal) { $script:baseAutopilotGoal = $bTxt }
              $steeredGoal = "$baseG | Chỉ đạo mới nhất: $bTxt"
              $script:agentHistory.Add("Chỉ đạo giọng nói: $bTxt")
              while ($script:agentHistory.Count -gt 6) { $script:agentHistory.RemoveAt(0) }
              $nextBeat = [Math]::Max(1, $script:currentAutopilotStep + 1)
              Invoke-LiveAgentStep -Goal $steeredGoal -Step $nextBeat -VerificationNote "Người dùng vừa ra lệnh điều chỉnh trực tiếp: '$bTxt' - hãy ưu tiên thực hiện ngay."
              return
            }
          }
        } catch {}
      }
    }
  }

  # Parallel Voice Barge-In VAD listener while Continuous Autopilot is running!
  if ($script:agentLiveOpen -and $script:agentContinuous -and $script:agentStepBusy -and $null -eq $script:bargeInHttpJob) {
    if (-not $script:voiceNative.IsRecording) {
      $script:voiceNative.VadAutoStopEnabled = $true
      $script:voiceNative.CooldownMs = 550
      [void]$script:voiceNative.StartRecording()
    } elseif ($script:voiceNative.ConsumeVadTriggered()) {
      $bWav = $script:voiceNative.StopRecording()
      $script:voiceNative.VadAutoStopEnabled = $true
      $script:voiceNative.CooldownMs = 450
      [void]$script:voiceNative.StartRecording()
      if ($bWav -and $bWav.Length -ge 1200) {
        $tok = Get-ControlToken
        if ($tok) {
          $winB64 = [SkydiveNative]::GetOpenWindowsVocabularyB64()
          $audSec = Get-WavDurationSec $bWav
          $bHdrs = @('X-Audio-Sec', [string]$audSec, 'X-Window-Context-B64', $winB64)
          $script:bargeInHttpJob = [SkydiveHttpJob]::StartPost('transcribe_bargein', "$baseUrl/api/voice/transcribe", $tok, $baseUrl, 'audio/wav', 'agent', $bWav, 20000, $null, $bHdrs, $false)
        }
      }
    }
  }

  if ($null -ne $script:pendingHttpJob) {
    $job = $script:pendingHttpJob
    if ($job.JobKind -eq 'agent_step' -and -not $job.Completed) {
      Drain-StreamingAgentJobLines $job
    }
    if ($job.Completed) {
      $script:pendingHttpJob = $null
      Complete-PendingHttpJob $job
      return
    }
    $elSec = [Math]::Round(([DateTime]::UtcNow - $job.StartedUtc).TotalSeconds, 1).ToString('0.0')
    if ($job.JobKind -eq 'transcribe_agent' -or $job.JobKind -eq 'transcribe_agent_spec') {
      $specLabel = if ($job.JobKind -eq 'transcribe_agent_spec') { 'Gối đầu nhanh' } else { 'Nhận diện giọng' }
      $script:pillTitle.Text = "$specLabel (${elSec}s)..."
    } elseif ($job.JobKind -eq 'agent_step') {
      $stNum = if ($job.Tag -and $job.Tag.Step) { [int]$job.Tag.Step } else { 1 }
      $mkCnt = if ($job.Tag -and $null -ne $job.Tag.MarkCount) { [int]$job.Tag.MarkCount } else { 0 }
      if ($script:agentContinuous) {
        $bargeTag = if ($script:voiceNative.HasSpoken) { ' [Đang nghe nói chen...]' } else { '' }
        $script:pillTitle.Text = "AUTOPILOT Nhịp $stNum$bargeTag | Đang tính nước đi (${elSec}s) - Nói/Esc dừng"
      } else {
        $script:pillTitle.Text = "Bước $stNum ($mkCnt nút UIA) | Đang phân tích màn hình (${elSec}s)..."
      }
    } elseif ($job.JobKind -eq 'transcribe_classic') {
      $script:pillTitle.Text = "Đang xử lý giọng nói (${elSec}s)..."
    }
    return
  }

  if ($script:agentLiveOpen) {
    if ($script:agentStepBusy) { return }
    if (-not $script:voiceNative.IsRecording) { return }

    # Invalidate speculative pre-transcription if user resumed speaking after pause
    if ($null -ne $script:speculativeHttpJob) {
      $snapSpoken = [int]$script:speculativeHttpJob.Tag.SpokenMs
      if ($script:voiceNative.SpokenMs -gt ($snapSpoken + 90)) {
        $script:speculativeHttpJob.Aborted = $true
        $script:speculativeHttpJob = $null
      }
    }

    # Phase 1: Launch background speculative early-STT at 240ms pause while mic stays open!
    if ($script:voiceNative.ConsumeSpeculativeReady()) {
      $tok = Get-ControlToken
      $specWav = $script:voiceNative.SnapshotCurrentWav()
      if ($tok -and $specWav -and $specWav.Length -ge 1100) {
        $winB64 = [SkydiveNative]::GetOpenWindowsVocabularyB64()
        $audSec = Get-WavDurationSec $specWav
        $specHdrs = @('X-Speculative', '1', 'X-Audio-Sec', [string]$audSec, 'X-Window-Context-B64', $winB64)
        $specTag = @{ SpokenMs = $script:voiceNative.SpokenMs; AudioSec = $audSec }
        $script:speculativeHttpJob = [SkydiveHttpJob]::StartPost('transcribe_speculative', "$baseUrl/api/voice/transcribe", $tok, $baseUrl, 'audio/wav', 'agent', $specWav, 20000, $specTag, $specHdrs, $false)
      }
    }

    # Phase 2: Confirmed end-of-turn VAD
    if ($script:voiceNative.ConsumeVadTriggered()) {
      Submit-LiveAgentUtterance
      return
    }

    $hk = $script:hotkeyPreset
    $fc = [SkydiveNative]::GetVideoRingCount()
    if ($script:voiceNative.HasSpoken) {
      $script:pillDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#EF4444')
      $specHint = if ($null -ne $script:speculativeHttpJob) { ' [STT+UIA gối đầu]' } else { '' }
      $script:pillTitle.Text = "ĐANG NGHE ($fc khung 24FPS)$specHint | Ngừng ~0.5s hoặc bấm $hk để chạy"
      if (-not $script:pillRunNow.Visible) {
        $script:pillAuto.Location = New-Object System.Drawing.Point(463, 9)
        $script:pillRunNow.Location = New-Object System.Drawing.Point(528, 9)
        $script:pillRunNow.Visible = $true
        $script:pillTitle.Size = New-Object System.Drawing.Size(424, 20)
      }
    } else {
      $script:pillDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#10B981')
      $script:pillTitle.Text = "LIVE SKYDIVE AGENT (UIA + 24 FPS) | Hãy nói yêu cầu... ($hk / Esc tắt)"
    }
    return
  }

  if (-not $script:voiceNative.IsRecording) {
    $script:recClockTimer.Stop()
    return
  }
  $sec = [int][Math]::Floor(([DateTime]::UtcNow - $script:voiceRecStartedAt).TotalSeconds)
  $mm = ('{0:D2}' -f [int][Math]::Floor($sec / 60))
  $ss = ('{0:D2}' -f ($sec % 60))
  $hk = $script:hotkeyPreset
  $modeTag = if ($script:voiceMode -eq 'ask') { 'Hỏi đáp Voice' } else { 'Dán chữ' }
  $script:pillTitle.Text = "REC ${mm}:${ss} | $modeTag - Bấm $hk để gửi - Esc hủy"
})

function Resolve-HotkeySpec([string]$Preset) {
  switch ($Preset) {
    'Alt+Q'            { return @{ Mods = [uint32]0x4001; Vk = [uint32]0x51 } }
    'Alt+Backquote'    { return @{ Mods = [uint32]0x4001; Vk = [uint32]0xC0 } }
    'Ctrl+Shift+Space' { return @{ Mods = [uint32]0x4006; Vk = [uint32]0x20 } }
    'F9'               { return @{ Mods = [uint32]0x4000; Vk = [uint32]0x78 } }
    default            { return @{ Mods = [uint32]0x4000; Vk = [uint32]0x78 } }
  }
}

$script:voiceNative = New-Object SkydiveNative

function Sync-HotkeyRegistration {
  $wantSig = if ($script:hotkeyEnabled) { "1|$($script:hotkeyPreset)" } else { '0|' }
  if ($script:registeredHotkeySig -eq $wantSig) { return }
  try { [void][SkydiveNative]::UnregisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_MAIN) } catch {}
  $script:registeredHotkeySig = $wantSig
  if ($script:hotkeyEnabled) {
    $spec = Resolve-HotkeySpec $script:hotkeyPreset
    [void][SkydiveNative]::RegisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_MAIN, $spec.Mods, $spec.Vk)
  }
}

function Invoke-Win32AgentActions($Actions, $UiMarkMap = $null, [ref]$PlannedWaitMs = ([ref]0)) {
  if (-not $Actions) { return '' }
  $summaries = New-Object System.Collections.Generic.List[string]
  $prevClip = $null
  $clipTouched = $false
  $actArr = @($Actions)
  for ($actIdx = 0; $actIdx -lt $actArr.Count; $actIdx++) {
    $a = $actArr[$actIdx]
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) { break }
    $kind = if ($a.kind) { ([string]$a.kind).Trim().ToLowerInvariant() } else { '' }
    $argStr = if ($null -ne $a.arg) { [string]$a.arg } else { '' }
    $numVal = if ($null -ne $a.num) { [int]$a.num } else { 0 }
    if ($script:voiceNative.IsRecording -and $kind -ne 'wait') {
      $script:voiceNative.CooldownMs = 550
    }
    switch ($kind) {
      'click_id' {
        if ($UiMarkMap -and $numVal -gt 0 -and $UiMarkMap.ContainsKey($numVal)) {
          $mk = $UiMarkMap[$numVal]
          [SkydiveNative]::ClickScreenPixel([int]$mk.ScreenX, [int]$mk.ScreenY, 'left', 1)
          $lbl = if ($mk.Name) { " '$($mk.Name)'" } else { '' }
          $summaries.Add("click_id(#$numVal$lbl)")
        } else {
          [SkydiveNative]::ClickCursorNorm([double]$a.x, [double]$a.y, 'left', 1)
          $summaries.Add("click($([int]$a.x),$([int]$a.y))")
        }
        Start-Sleep -Milliseconds 45
      }
      'click' {
        if ($UiMarkMap -and $numVal -gt 0 -and $UiMarkMap.ContainsKey($numVal)) {
          $mk = $UiMarkMap[$numVal]
          [SkydiveNative]::ClickScreenPixel([int]$mk.ScreenX, [int]$mk.ScreenY, 'left', 1)
          $summaries.Add("click_id(#$numVal)")
        } else {
          [SkydiveNative]::ClickCursorNorm([double]$a.x, [double]$a.y, 'left', 1)
          $summaries.Add("click($([int]$a.x),$([int]$a.y))")
        }
        Start-Sleep -Milliseconds 45
      }
      'right_click' {
        if ($UiMarkMap -and $numVal -gt 0 -and $UiMarkMap.ContainsKey($numVal)) {
          $mk = $UiMarkMap[$numVal]
          [SkydiveNative]::ClickScreenPixel([int]$mk.ScreenX, [int]$mk.ScreenY, 'right', 1)
          $summaries.Add("right_click(#$numVal)")
        } else {
          [SkydiveNative]::ClickCursorNorm([double]$a.x, [double]$a.y, 'right', 1)
          $summaries.Add("right_click($([int]$a.x),$([int]$a.y))")
        }
        Start-Sleep -Milliseconds 45
      }
      'double_click' {
        if ($UiMarkMap -and $numVal -gt 0 -and $UiMarkMap.ContainsKey($numVal)) {
          $mk = $UiMarkMap[$numVal]
          [SkydiveNative]::ClickScreenPixel([int]$mk.ScreenX, [int]$mk.ScreenY, 'left', 2)
          $summaries.Add("double_click(#$numVal)")
        } else {
          [SkydiveNative]::ClickCursorNorm([double]$a.x, [double]$a.y, 'left', 2)
          $summaries.Add("double_click($([int]$a.x),$([int]$a.y))")
        }
        Start-Sleep -Milliseconds 55
      }
      'move' {
        [SkydiveNative]::MoveCursorNorm([double]$a.x, [double]$a.y)
        $summaries.Add("move($([int]$a.x),$([int]$a.y))")
        Start-Sleep -Milliseconds 25
      }
      'drag' {
        [SkydiveNative]::DragCursorNorm([double]$a.x, [double]$a.y, [double]$a.toX, [double]$a.toY)
        $summaries.Add("drag($([int]$a.x),$([int]$a.y)->$([int]$a.toX),$([int]$a.toY))")
        Start-Sleep -Milliseconds 45
      }
      'scroll' {
        $d = if ($numVal -ne 0) { $numVal } else { -5 }
        [SkydiveNative]::ScrollCursorNorm([double]$a.x, [double]$a.y, $d)
        $summaries.Add("scroll($d @ $([int]$a.x),$([int]$a.y))")
        Start-Sleep -Milliseconds 45
      }
      { $_ -eq 'type' -or $_ -eq 'type_enter' } {
        $sendEnter = ($kind -eq 'type_enter')
        if ($UiMarkMap -and $numVal -gt 0 -and $UiMarkMap.ContainsKey($numVal)) {
          $mk = $UiMarkMap[$numVal]
          [SkydiveNative]::ClickScreenPixel([int]$mk.ScreenX, [int]$mk.ScreenY, 'left', 1)
          Start-Sleep -Milliseconds 65
        }
        if ($argStr.Length -gt 0) {
          if (-not $clipTouched) {
            $clipTouched = $true
            try {
              if ([System.Windows.Forms.Clipboard]::ContainsText()) {
                $prevClip = [System.Windows.Forms.Clipboard]::GetText()
              }
            } catch {}
          }
          try { [System.Windows.Forms.Clipboard]::SetText($argStr) } catch {}
          Start-Sleep -Milliseconds 18
          [SkydiveNative]::SendCtrlV([bool]$sendEnter)
          Start-Sleep -Milliseconds 85
          $shortT = if ($argStr.Length -gt 24) { $argStr.Substring(0, 24) + '...' } else { $argStr }
          $idNote = if ($numVal -gt 0) { "#$numVal," } else { '' }
          $summaries.Add("type(${idNote}'$shortT', enter=$sendEnter)")
        } elseif ($sendEnter) {
          [SkydiveNative]::SendKeyChord('enter')
          $summaries.Add('key(enter)')
          Start-Sleep -Milliseconds 40
        }
      }
      'key' {
        $kStr = $argStr.Trim()
        if ($kStr) {
          [SkydiveNative]::SendKeyChord($kStr)
          $summaries.Add("key($kStr)")
          Start-Sleep -Milliseconds 45
        }
      }
      'open' {
        $tgt = $argStr.Trim()
        if ($tgt) {
          [void][SkydiveNative]::OpenTargetForeground($tgt)
          $summaries.Add("open($tgt)")
          Start-Sleep -Milliseconds 160
        }
      }
      'wait' {
        $maxW = if ($script:agentContinuous) { 6000 } else { 2500 }
        $defW = if ($script:agentContinuous) { 3000 } else { 250 }
        $wMs = if ($numVal -gt 0) { [Math]::Max(40, [Math]::Min($maxW, $numVal)) } else { $defW }
        $summaries.Add("wait(${wMs}ms)")
        $isLastAct = ($actIdx -ge ($actArr.Count - 1))
        if ($isLastAct -and $wMs -ge 350 -and $null -ne $PlannedWaitMs) {
          if ($wMs -gt [int]$PlannedWaitMs.Value) { $PlannedWaitMs.Value = $wMs }
        } else {
          Start-Sleep -Milliseconds ([Math]::Min(600, $wMs))
        }
      }
    }
  }
  if ($clipTouched -and $null -ne $prevClip -and $prevClip.Length -gt 0) {
    $rt = New-Object System.Windows.Forms.Timer
    $rt.Interval = 520
    $rt.Tag = $prevClip
    $rt.Add_Tick({
      param($ts, $te)
      $ts.Stop()
      try { [System.Windows.Forms.Clipboard]::SetText([string]$ts.Tag) } catch {}
      $ts.Dispose()
    })
    $rt.Start()
  }
  return ($summaries -join ', ')
}

function Start-LiveAgentListening([string]$DetailBody = '') {
  if (-not $script:agentLiveOpen) { return }
  Stop-SettleTimer
  if ($script:bargeInHttpJob) { $script:bargeInHttpJob.Aborted = $true }
  $script:pendingHttpJob = $null
  $script:speculativeHttpJob = $null
  $script:bargeInHttpJob = $null
  $script:agentContinuous = $false
  $script:baseAutopilotGoal = ''
  $script:currentAutopilotStep = 0
  $script:consecutiveAgentErrors = 0
  $script:agentStepBusy = $false
  $script:voiceBusy = $false
  $script:agentAbortRequested = $false
  $script:voiceNative.VadAutoStopEnabled = $true
  [SkydiveNative]::StartVideoStream(24)
  if (-not $script:screenStreamTimer.Enabled) {
    $script:screenStreamTimer.Start()
  }
  if (-not $script:voiceNative.IsRecording) {
    if (-not $script:voiceNative.StartRecording()) {
      $script:agentLiveOpen = $false
      $script:screenStreamTimer.Stop()
      [SkydiveNative]::StopVideoStream()
      Show-VoicePill 'Không mở được Microphone trên Windows' '#EF4444' '' 2800
      return
    }
  }
  $script:voiceRecStartedAt = [DateTime]::UtcNow
  try { [void][SkydiveNative]::RegisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_ESC, 0x4000, 0x1B) } catch {}
  $hk = $script:hotkeyPreset
  Show-VoicePill "LIVE SKYDIVE AGENT (UIA + 24 FPS) | Hãy nói yêu cầu... ($hk / Esc tắt)" '#10B981' $DetailBody 0
  if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
  $miTrigger.Text = "Tắt Live Skydive Agent ($hk)"
}

function Stop-LiveAgentSession([string]$ReasonMsg = 'Đã tắt phiên Live Skydive Agent') {
  $script:agentAbortRequested = $true
  Stop-SettleTimer
  if ($script:pendingHttpJob) { $script:pendingHttpJob.Aborted = $true }
  if ($script:speculativeHttpJob) { $script:speculativeHttpJob.Aborted = $true }
  if ($script:bargeInHttpJob) { $script:bargeInHttpJob.Aborted = $true }
  $script:pendingHttpJob = $null
  $script:speculativeHttpJob = $null
  $script:bargeInHttpJob = $null
  $script:agentContinuous = $false
  $script:baseAutopilotGoal = ''
  $script:currentAutopilotStep = 0
  $script:consecutiveAgentErrors = 0
  $script:agentLiveOpen = $false
  $script:agentStepBusy = $false
  $script:voiceBusy = $false
  $script:recClockTimer.Stop()
  $script:screenStreamTimer.Stop()
  [SkydiveNative]::StopVideoStream()
  $script:screenRing.Clear()
  $script:voiceNative.VadAutoStopEnabled = $false
  try { [void]$script:voiceNative.StopRecording() } catch {}
  try { [void][SkydiveNative]::UnregisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_ESC) } catch {}
  $miTrigger.Text = "Bật Live Skydive Agent ($($script:hotkeyPreset))"
  if ($ReasonMsg) {
    Show-VoicePill $ReasonMsg '#F59E0B' '' 1500
  } else {
    $script:voicePill.Hide()
  }
}

function Invoke-LiveAgentStep(
  [string]$Goal,
  [int]$Step = 1,
  $InitialFramePack = $null,
  [string]$VerificationNote = '',
  [switch]$FromSpeculative,
  [double]$AudioSec = 0.0
) {
  if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
    if ($script:agentLiveOpen) { Start-LiveAgentListening 'Đã dừng thao tác theo yêu cầu (Esc).' }
    return
  }
  $token = Get-ControlToken
  if (-not $token) {
    Start-LiveAgentListening "Chưa kết nối được dịch vụ Skydive (:$Port)."
    return
  }
  $script:agentStepBusy = $true
  $script:voiceBusy = $true

  $pack = if ($InitialFramePack) { $InitialFramePack } else { Get-RollingAgentFrames -ForceFresh -IncludeUiaAndCrop }
  $snap = $pack.Latest
  $uiMarkMap = @{}
  $uiMarkDtos = @()
  if ($snap -and $snap.UiMarks) {
    foreach ($mk in $snap.UiMarks) {
      $uiMarkMap[[int]$mk.Id] = $mk
      $uiMarkDtos += @{
        id   = [int]$mk.Id
        role = [string]$mk.Role
        name = [string]$mk.Name
        x    = [int]$mk.NormX
        y    = [int]$mk.NormY
      }
    }
  }

  $goalShort = if ($Goal.Length -gt 42) { $Goal.Substring(0, 42) + '...' } else { $Goal }
  $mkCount = $uiMarkDtos.Count
  $stepPrefix = if ($script:agentContinuous) { "AUTOPILOT Nhịp $Step ($mkCount nút UIA)" } else { "Bước $Step ($mkCount nút UIA)" }
  Show-VoicePill "$stepPrefix | Đang xử lý: $goalShort" '#F59E0B' "Đã nghe: `"$Goal`"" 0

  $bodyObj = @{
    goal              = $Goal
    step              = $Step
    maxSteps          = $(if ($script:agentContinuous) { 240 } else { 6 })
    continuous        = [bool]$script:agentContinuous
    fromSpeculative   = [bool]$FromSpeculative
    audioSec          = $AudioSec
    monitorIndex      = [int]$snap.MonitorIndex
    screenWidth       = [int]$snap.ScreenWidth
    screenHeight      = [int]$snap.ScreenHeight
    cursorX           = [int]$snap.CursorX
    cursorY           = [int]$snap.CursorY
    activeWindowTitle = [string]$snap.ActiveWindowTitle
    frames            = @($pack.Frames)
    focusCrop         = [string]$snap.FocusCropDataUrl
    focusCropLabel    = [string]$snap.FocusCropLabel
    uiMarks           = $uiMarkDtos
    subgoals          = @($script:agentSubgoals)
    verificationNote  = $VerificationNote
    history           = @($script:agentHistory)
    recentReplies     = @($script:recentAgentReplies)
  }
  $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes(($bodyObj | ConvertTo-Json -Depth 7 -Compress))
  $stepTag = @{
    Goal           = $Goal
    Step           = $Step
    MarkCount      = $mkCount
    PreSnap        = $snap
    UiMarkMap      = $uiMarkMap
    EarlyCount     = 0
    EarlySummaries = (New-Object System.Collections.Generic.List[string])
    HadOpen        = $false
    HadType        = $false
    PlannedWaitMs  = 0
    FinalEvent     = $null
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

function Submit-LiveAgentUtterance {
  if (-not $script:agentLiveOpen -or $script:agentStepBusy) { return }
  $finalSpokenMs = $script:voiceNative.SpokenMs
  $wavBytes = $script:voiceNative.StopRecording()
  $framePack = Get-RollingAgentFrames -ForceFresh -IncludeUiaAndCrop

  # Check if Speculative Early-STT job is valid and covers the entire spoken utterance!
  if ($null -ne $script:speculativeHttpJob -and -not $script:speculativeHttpJob.Aborted) {
    $specJob = $script:speculativeHttpJob
    $script:speculativeHttpJob = $null
    $specSpoken = [int]$specJob.Tag.SpokenMs
    if ($finalSpokenMs -le ($specSpoken + 90)) {
      $specJob.Tag.FramePack = $framePack
      $specJob.JobKind = 'transcribe_agent_spec'
      $script:agentStepBusy = $true
      $script:voiceBusy = $true
      $script:agentAbortRequested = $false
      Show-VoicePill 'Hoàn tất nhận diện giọng gối đầu...' '#F59E0B' '' 0
      $script:pendingHttpJob = $specJob
      if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
      return
    }
  }
  $script:speculativeHttpJob = $null

  if (-not $wavBytes -or $wavBytes.Length -lt 1100) {
    Start-LiveAgentListening ''
    return
  }
  $token = Get-ControlToken
  if (-not $token) {
    Start-LiveAgentListening "Chưa kết nối được dịch vụ Skydive (:$Port)."
    return
  }
  $script:agentStepBusy = $true
  $script:voiceBusy = $true
  $script:agentAbortRequested = $false
  Show-VoicePill 'Đang nhận diện giọng nói (0.0s)...' '#F59E0B' '' 0

  $winB64 = [SkydiveNative]::GetOpenWindowsVocabularyB64()
  $audSec = Get-WavDurationSec $wavBytes
  $hdrs = @('X-Audio-Sec', [string]$audSec, 'X-Window-Context-B64', $winB64)
  $utterTag = @{ FramePack = $framePack; AudioSec = $audSec }
  $script:pendingHttpJob = [SkydiveHttpJob]::StartPost('transcribe_agent', "$baseUrl/api/voice/transcribe", $token, $baseUrl, 'audio/wav', 'agent', $wavBytes, 25000, $utterTag, $hdrs, $false)
  if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
}

function Start-VoiceCapture {
  if ($script:voiceMode -eq 'agent') {
    if ($script:agentLiveOpen) { return }
    $script:agentLiveOpen = $true
    $script:screenRing.Clear()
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
  if ($script:voiceBusy -or $script:voiceNative.IsRecording) { return }
  $script:voiceNative.VadAutoStopEnabled = $false
  $script:voiceTargetHwnd = [SkydiveNative]::GetForegroundWindow()
  if (-not $script:voiceNative.StartRecording()) {
    Show-VoicePill 'Không mở được Microphone trên Windows' '#EF4444' '' 2800
    return
  }
  $script:voiceRecStartedAt = [DateTime]::UtcNow
  try { [void][SkydiveNative]::RegisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_ESC, 0x4000, 0x1B) } catch {}
  $hk = $script:hotkeyPreset
  $modeTag = if ($script:voiceMode -eq 'ask') { 'Hỏi đáp Voice' } else { 'Dán chữ' }
  Show-VoicePill "REC 00:00 | $modeTag - Bấm $hk để gửi - Esc hủy" '#EF4444'
  $script:recClockTimer.Start()
  $miTrigger.Text = 'Dừng thu & Gửi ngay'
}

function Stop-VoiceCapture([bool]$Cancel = $false) {
  $script:recClockTimer.Stop()
  try { [void][SkydiveNative]::UnregisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_ESC) } catch {}
  $miTrigger.Text = "Bắt đầu thu âm ($($script:hotkeyPreset))"
  $wavBytes = $script:voiceNative.StopRecording()
  if ($Cancel) {
    $script:pendingHttpJob = $null
    $script:voiceBusy = $false
    Show-VoicePill 'Đã hủy thu âm' '#F59E0B' '' 1200
    return
  }
  if (-not $wavBytes -or $wavBytes.Length -lt 1600) {
    Show-VoicePill 'Đoạn thu âm quá ngắn - Chưa gửi' '#F59E0B' '' 1600
    return
  }
  $token = Get-ControlToken
  if (-not $token) {
    Show-VoicePill "Chưa kết nối được dịch vụ Skydive (:$Port)" '#EF4444' '' 2600
    return
  }

  $script:voiceBusy = $true
  Show-VoicePill 'Đang xử lý giọng nói (0.0s)...' '#F59E0B'
  $winB64 = [SkydiveNative]::GetOpenWindowsVocabularyB64()
  $hdrs = @('X-Window-Context-B64', $winB64)
  $script:pendingHttpJob = [SkydiveHttpJob]::StartPost('transcribe_classic', "$baseUrl/api/voice/transcribe", $token, $baseUrl, 'audio/wav', $script:voiceMode, $wavBytes, 40000, $null, $hdrs, $false)
  $script:recClockTimer.Start()
}

function Stop-ActiveAgentExecution([string]$ListenNote = 'Đã dừng thao tác hiện tại - Sẵn sàng nghe lệnh mới.') {
  $script:agentAbortRequested = $true
  $script:agentContinuous = $false
  $script:baseAutopilotGoal = ''
  Stop-SettleTimer
  if ($script:pendingHttpJob) { $script:pendingHttpJob.Aborted = $true; $script:pendingHttpJob = $null }
  if ($script:bargeInHttpJob) { $script:bargeInHttpJob.Aborted = $true; $script:bargeInHttpJob = $null }
  Start-LiveAgentListening $ListenNote
}

function Flush-BargeInUtteranceNow {
  if (-not ($script:agentLiveOpen -and $script:agentContinuous -and $script:agentStepBusy)) { return $false }
  if ($null -ne $script:bargeInHttpJob -or -not $script:voiceNative.IsRecording -or -not $script:voiceNative.HasSpoken) { return $false }
  $bWav = $script:voiceNative.StopRecording()
  $script:voiceNative.VadAutoStopEnabled = $true
  $script:voiceNative.CooldownMs = 450
  [void]$script:voiceNative.StartRecording()
  if ($bWav -and $bWav.Length -ge 1200) {
    $tok = Get-ControlToken
    if ($tok) {
      $winB64 = [SkydiveNative]::GetOpenWindowsVocabularyB64()
      $audSec = Get-WavDurationSec $bWav
      $bHdrs = @('X-Audio-Sec', [string]$audSec, 'X-Window-Context-B64', $winB64)
      $script:bargeInHttpJob = [SkydiveHttpJob]::StartPost('transcribe_bargein', "$baseUrl/api/voice/transcribe", $tok, $baseUrl, 'audio/wav', 'agent', $bWav, 20000, $null, $bHdrs, $false)
      return $true
    }
  }
  return $false
}

function Toggle-VoiceCapture {
  if ($script:voiceMode -eq 'agent') {
    if ($script:agentLiveOpen) {
      if (-not $script:agentStepBusy -and $script:voiceNative.IsRecording -and $script:voiceNative.HasSpoken) {
        Submit-LiveAgentUtterance
      } elseif (Flush-BargeInUtteranceNow) {
        return
      } elseif ($script:agentContinuous -and $script:agentStepBusy) {
        Stop-ActiveAgentExecution 'Đã dừng Autopilot - Sẵn sàng nghe lệnh mới.'
      } else {
        Stop-LiveAgentSession
      }
    } else {
      Start-VoiceCapture
    }
    return
  }
  if ($script:voiceBusy) { return }
  if ($script:voiceNative.IsRecording) {
    Stop-VoiceCapture -Cancel:$false
  } else {
    Start-VoiceCapture
  }
}

$script:pillAuto.Add_Click({
  if ($script:agentContinuous -and $script:agentStepBusy) {
    $script:agentContinuous = $false
    $script:autopilotForceMode = $false
    $script:baseAutopilotGoal = ''
    Sync-PillAutoBadge
    $script:pillTitle.Text = 'Đã tắt lặp Autopilot - Sẽ dừng sau nhịp hiện tại'
  } else {
    $script:autopilotForceMode = -not $script:autopilotForceMode
    Sync-PillAutoBadge
  }
})

$script:pillRunNow.Add_Click({
  if ($script:agentLiveOpen -and $script:voiceNative.IsRecording -and -not $script:agentStepBusy) {
    Submit-LiveAgentUtterance
  }
})

$script:pillClose.Add_Click({
  if ($script:agentLiveOpen) {
    if ($script:agentStepBusy) {
      Stop-ActiveAgentExecution 'Đã dừng thao tác hiện tại - Sẵn sàng nghe lệnh mới.'
    } else {
      Stop-LiveAgentSession
    }
    return
  }
  if ($script:voiceNative.IsRecording) {
    Stop-VoiceCapture -Cancel:$false
  } else {
    $script:voicePill.Hide()
  }
})

# Instant <1.5ms Win32 PostMessage Wakeup from WaveIn DMA thread (0ms timer wait!)
$script:voiceNative.add_VoiceSignalReady({
  param($s, $sigKind)
  if (-not $script:agentLiveOpen) { return }
  if ($sigKind -eq 2) {
    if ($script:agentContinuous -and $script:agentStepBusy -and $null -eq $script:bargeInHttpJob) {
      if ($script:voiceNative.ConsumeVadTriggered()) {
        $bWav = $script:voiceNative.StopRecording()
        $script:voiceNative.VadAutoStopEnabled = $true
        $script:voiceNative.CooldownMs = 450
        [void]$script:voiceNative.StartRecording()
        if ($bWav -and $bWav.Length -ge 1200) {
          $tok = Get-ControlToken
          if ($tok) {
            $winB64 = [SkydiveNative]::GetOpenWindowsVocabularyB64()
            $audSec = Get-WavDurationSec $bWav
            $bHdrs = @('X-Audio-Sec', [string]$audSec, 'X-Window-Context-B64', $winB64)
            $script:bargeInHttpJob = [SkydiveHttpJob]::StartPost('transcribe_bargein', "$baseUrl/api/voice/transcribe", $tok, $baseUrl, 'audio/wav', 'agent', $bWav, 20000, $null, $bHdrs, $false)
          }
        }
      }
    } elseif (-not $script:agentStepBusy -and $script:voiceNative.IsRecording) {
      if ($script:voiceNative.ConsumeVadTriggered()) {
        Submit-LiveAgentUtterance
      }
    }
  } elseif ($sigKind -eq 1 -and -not $script:agentStepBusy -and $script:voiceNative.IsRecording) {
    if ($script:voiceNative.ConsumeSpeculativeReady()) {
      $tok = Get-ControlToken
      $specWav = $script:voiceNative.SnapshotCurrentWav()
      if ($tok -and $specWav -and $specWav.Length -ge 1100) {
        $winB64 = [SkydiveNative]::GetOpenWindowsVocabularyB64()
        $audSec = Get-WavDurationSec $specWav
        $specHdrs = @('X-Speculative', '1', 'X-Audio-Sec', [string]$audSec, 'X-Window-Context-B64', $winB64)
        $specTag = @{ SpokenMs = $script:voiceNative.SpokenMs; AudioSec = $audSec }
        $script:speculativeHttpJob = [SkydiveHttpJob]::StartPost('transcribe_speculative', "$baseUrl/api/voice/transcribe", $tok, $baseUrl, 'audio/wav', 'agent', $specWav, 20000, $specTag, $specHdrs, $false)
      }
    }
  }
})

$script:voiceNative.add_HotKeyPressed({
  param($s, $hotkeyId)
  if ($hotkeyId -eq $script:HOTKEY_ID_MAIN) {
    Toggle-VoiceCapture
  } elseif ($hotkeyId -eq $script:HOTKEY_ID_ESC) {
    if ($script:agentLiveOpen) {
      if ($script:agentStepBusy) {
        Stop-ActiveAgentExecution 'Đã dừng thao tác hiện tại (Esc) - Sẵn sàng nghe lệnh mới.'
      } else {
        Stop-LiveAgentSession
      }
    } elseif ($script:voiceNative.IsRecording) {
      Stop-VoiceCapture -Cancel:$true
    }
  }
})

Sync-HotkeyRegistration

$miTrigger = New-Object System.Windows.Forms.ToolStripMenuItem('Bật Live Skydive Agent (F9)')
$miTrigger.Font = New-Object System.Drawing.Font($miTrigger.Font, [System.Drawing.FontStyle]::Bold)
$miTrigger.Add_Click({ Toggle-VoiceCapture })

$miModeMenu = New-Object System.Windows.Forms.ToolStripMenuItem('Chế độ hoạt động')
$miModeAgent = New-Object System.Windows.Forms.ToolStripMenuItem('Skydive Agent (UIA Set-of-Mark + Autopilot liên tục)')
$miModeAgent.Checked = $true
$miModeAgent.Add_Click({ if (Invoke-AgentApi '/api/settings' @{ voiceMode = 'agent' }) { Update-TrayState } })

$miModePaste = New-Object System.Windows.Forms.ToolStripMenuItem('Dictate Paste (Dán chữ vào cửa sổ đang mở)')
$miModePaste.Add_Click({
  if ($script:agentLiveOpen) { Stop-LiveAgentSession '' }
  if (Invoke-AgentApi '/api/settings' @{ voiceMode = 'paste' }) { Update-TrayState }
})

$miModeAsk = New-Object System.Windows.Forms.ToolStripMenuItem('Voice Q&A (Hỏi đáp nhanh)')
$miModeAsk.Add_Click({
  if ($script:agentLiveOpen) { Stop-LiveAgentSession '' }
  if (Invoke-AgentApi '/api/settings' @{ voiceMode = 'ask' }) { Update-TrayState }
})
[void]$miModeMenu.DropDownItems.AddRange(@($miModeAgent, $miModePaste, $miModeAsk))

$miHkMenu = New-Object System.Windows.Forms.ToolStripMenuItem('Đổi phím tắt kích hoạt')
$hkOptions = @(
  @{ Key = 'F9';               Label = 'Phím F9 (Khuyên dùng)' },
  @{ Key = 'Ctrl+Shift+Space'; Label = 'Ctrl + Shift + Space' },
  @{ Key = 'Alt+Q';            Label = 'Alt + Q' },
  @{ Key = 'Alt+Backquote';    Label = 'Alt + ~ (Phím dưới Esc)' }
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
      $notify.ShowBalloonTip(2000, 'Skydive Desktop Agent', "Đã đổi phím tắt kích hoạt sang: $k.", [System.Windows.Forms.ToolTipIcon]::Info)
    }
  })
  $hkItems[$opt.Key] = $it
  [void]$miHkMenu.DropDownItems.Add($it)
}

$script:miAutopilotForce = New-Object System.Windows.Forms.ToolStripMenuItem('Luôn bật Autopilot liên tục cho mọi lệnh')
$script:miAutopilotForce.Add_Click({
  $script:autopilotForceMode = -not $script:autopilotForceMode
  Sync-PillAutoBadge
})

$miClearCtx = New-Object System.Windows.Forms.ToolStripMenuItem('Xóa bộ nhớ ngữ cảnh phiên')
$miClearCtx.Add_Click({
  if (Invoke-AgentApi '/api/session/clear' @{}) {
    Update-TrayState
    $notify.ShowBalloonTip(2000, 'Skydive Desktop Agent', 'Đã xóa bộ nhớ ngữ cảnh hội thoại của phiên.', [System.Windows.Forms.ToolTipIcon]::Info)
  }
})

$miStartup = New-Object System.Windows.Forms.ToolStripMenuItem('Tự chạy ẩn cùng Windows')
$miStartup.CheckOnClick = $true
$miStartup.Checked = (Test-Path $startupShortcut)
$miStartup.Add_Click({
  Set-AutoStart ([bool]$miStartup.Checked)
})

$miExit = New-Object System.Windows.Forms.ToolStripMenuItem('Thoát & Tắt Skydive Agent')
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
    $notify.Text = "Skydive Agent - Chờ kết nối :$Port"
    $miHeader.Text = "Đang khởi động dịch vụ trên 127.0.0.1:$Port..."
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
  Sync-HotkeyRegistration

  $provTag = if (-not $ready) { 'Chưa cấu hình API/CLI' } elseif ($prov.resolved -eq 'openai-api') { "API ($($prov.openaiVisionModel))" } else { "Codex CLI ($($prov.codexCliModel))" }
  $cnt = if ($st.stats -and $null -ne $st.stats.totalCount) { [int]$st.stats.totalCount } else { 0 }
  $miHeader.Text = "$provTag | Phím: $($script:hotkeyPreset) | $cnt lượt"

  $tip = "Skydive v1.3 | $provTag | Phím $($script:hotkeyPreset)"
  if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
  $notify.Text = $tip

  if ($script:voiceMode -eq 'agent') {
    $miTrigger.Text = if ($script:agentLiveOpen) { "Tắt Live Skydive Agent ($($script:hotkeyPreset))" } else { "Bật Live Skydive Agent ($($script:hotkeyPreset))" }
  } elseif (-not $script:voiceNative.IsRecording) {
    $miTrigger.Text = "Bắt đầu thu âm ($($script:hotkeyPreset))"
  }

  $miModeAgent.Checked = ($script:voiceMode -eq 'agent')
  $miModePaste.Checked = ($script:voiceMode -eq 'paste')
  $miModeAsk.Checked   = ($script:voiceMode -eq 'ask')
  foreach ($k in $hkItems.Keys) {
    $hkItems[$k].Checked = ($k -eq $script:hotkeyPreset)
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 4000
$timer.Add_Tick({ Update-TrayState })
$timer.Start()

Start-Sleep -Milliseconds 1000
Update-TrayState
$notify.ShowBalloonTip(
  2800,
  'Skydive Desktop Agent v1.3 đang chạy',
  "Bấm phím $($script:hotkeyPreset) để bật Live 24 FPS Zero-Copy + Fast-Drop VAD + Autopilot tự hành.",
  [System.Windows.Forms.ToolTipIcon]::Info
)

[System.Windows.Forms.Application]::Run()

try { $timer.Dispose() } catch {}
Stop-SettleTimer
try { $script:screenStreamTimer.Dispose() } catch {}
try { $script:recClockTimer.Dispose() } catch {}
try { $script:pillHideTimer.Dispose() } catch {}
try { [void][SkydiveNative]::UnregisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_MAIN) } catch {}
try { [void][SkydiveNative]::UnregisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_ESC) } catch {}
try { $script:voiceNative.Dispose() } catch {}
try { $script:voicePill.Dispose() } catch {}
try { $notify.Dispose() } catch {}
foreach ($ic in $icons.Values) { try { $ic.Dispose() } catch {} }
try { if (Test-Path $trayPidFile) { Remove-Item $trayPidFile -Force } } catch {}
try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
