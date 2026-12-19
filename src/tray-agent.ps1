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
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"
using System;
using System.IO;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class SkydiveTrayIcon {
  [DllImport("user32.dll", CharSet = CharSet.Auto)]
  public static extern bool DestroyIcon(IntPtr handle);
}

public sealed class SkydiveScreenFrame {
  public string DataUrl;
  public byte[] LumaSig;
  public int ScreenWidth;
  public int ScreenHeight;
  public int CursorX;
  public int CursorY;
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
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")]
  private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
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

  static SkydiveNative() {
    try { SetProcessDPIAware(); } catch {}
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
  public volatile bool VadAutoStopEnabled = false;
  public volatile int CooldownMs = 0;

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
  private int _speechChunks = 0;
  private int _silenceMs = 0;
  private int _totalRecMs = 0;
  private int _spokenMs = 0;
  private int _peakRms = 0;
  private int _hwSampleRate = 48000;
  private int _hwChannels = 2;
  private int _outSampleRate = 24000;
  private readonly object _sync = new object();

  public SkydiveNative() {
    CreateParams cp = new CreateParams();
    cp.Caption = "SkydiveHotkeySink";
    this.CreateHandle(cp);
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

  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0312) {
      int id = m.WParam.ToInt32();
      var h = HotKeyPressed;
      if (h != null) h(this, id);
      return;
    }
    base.WndProc(ref m);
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
          int outSamples = stereoFrames / 2;
          if (outSamples > 0) {
            long sqL = 0, sqR = 0, sqMid = 0;
            for (int f = 0; f < stereoFrames; f += 2) {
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
              int f1 = o * 2;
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

          if (prevTotalMs >= 150 || !VadAutoStopEnabled) {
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
          } else if (VadAutoStopEnabled && !_vadTriggered && _totalRecMs >= 180) {
            int speechThresh = Math.Max(240, Math.Min(1450, (_noiseFloor * 12) / 5 + 140));
            int continueThresh = Math.Max(110, _noiseFloor + ((speechThresh - _noiseFloor) * 26) / 100);
            if (rms >= speechThresh) {
              _speechChunks++;
              _silenceMs = 0;
              _spokenMs += chunkMs;
              if (rms > _peakRms) _peakRms = rms;
              if ((_speechChunks >= 3 && _peakRms >= speechThresh + 75) || (_speechChunks >= 2 && _peakRms >= speechThresh + 200)) {
                _hasSpoken = true;
              }
            } else if (_hasSpoken) {
              if (rms >= continueThresh) {
                _spokenMs += chunkMs;
                _silenceMs = 0;
              } else {
                _silenceMs += chunkMs;
                int needSilenceMs = _spokenMs <= 1500 ? 1050 : 1250;
                if (_silenceMs >= needSilenceMs) {
                  _vadTriggered = true;
                }
              }
            } else {
              if (_speechChunks > 0) _speechChunks--;
              if (_speechChunks == 0) _peakRms = 0;
              int nextFloor = (_noiseFloor * 7 + rms) / 8;
              _noiseFloor = Math.Max(40, Math.Min(850, nextFloor));
            }
            if (_hasSpoken && _spokenMs >= 25000) {
              _vadTriggered = true;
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
        _outSampleRate = 24000;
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

      _pcmStream = new MemoryStream(160 * 1024);
      _currentRms = 0;
      _hasSpoken = false;
      _vadTriggered = false;
      _speechChunks = 0;
      _silenceMs = 0;
      _totalRecMs = 0;
      _spokenMs = 0;
      _peakRms = 0;
      _recording = true;
      int bufSize = ((_hwSampleRate * _hwChannels * 2 * 150) / 1000) & ~3;
      int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
      for (int i = 0; i < 5; i++) {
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

  public byte[] StopRecording() {
    IntPtr hLocal = IntPtr.Zero;
    int wavRate = 24000;
    lock (_sync) {
      if (!_recording && _hWave == IntPtr.Zero) return null;
      _recording = false;
      _vadTriggered = false;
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
    if (pcmBytes == null || pcmBytes.Length < 640) return null;
    int totalSamples = pcmBytes.Length / 2;
    if (totalSamples > 200) {
      long sum = 0;
      for (int i = 0; i < totalSamples; i++) {
        sum += BitConverter.ToInt16(pcmBytes, i * 2);
      }
      int dc = (int)(sum / totalSamples);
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
      bw.Write(System.Text.Encoding.ASCII.GetBytes("RIFF"));
      bw.Write((uint)(36 + pcmBytes.Length));
      bw.Write(System.Text.Encoding.ASCII.GetBytes("WAVEfmt "));
      bw.Write((uint)16);
      bw.Write((ushort)1);
      bw.Write((ushort)1);
      bw.Write((uint)wavRate);
      bw.Write((uint)(wavRate * 2));
      bw.Write((ushort)2);
      bw.Write((ushort)16);
      bw.Write(System.Text.Encoding.ASCII.GetBytes("data"));
      bw.Write((uint)pcmBytes.Length);
      bw.Write(pcmBytes);
      return ms.ToArray();
    }
  }

  public static SkydiveScreenFrame CaptureScreenSnapshot(int maxWidth, long jpegQuality) {
    Rectangle bounds = new Rectangle(0, 0, 1920, 1080);
    try {
      if (Screen.PrimaryScreen != null) bounds = Screen.PrimaryScreen.Bounds;
    } catch {}
    int sw = Math.Max(320, bounds.Width);
    int sh = Math.Max(240, bounds.Height);
    int relX = sw / 2;
    int relY = sh / 2;
    try {
      Point cur = Cursor.Position;
      relX = cur.X - bounds.Left;
      relY = cur.Y - bounds.Top;
    } catch {}
    int dstW = sw > maxWidth ? maxWidth : sw;
    int dstH = Math.Max(180, (int)Math.Round((double)sh * (double)dstW / (double)sw));

    byte[] sig = new byte[64];
    string dataUrl = "";
    bool copiedOk = false;

    using (Bitmap full = new Bitmap(sw, sh, PixelFormat.Format24bppRgb)) {
      using (Graphics gFull = Graphics.FromImage(full)) {
        try {
          gFull.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, new Size(sw, sh), CopyPixelOperation.SourceCopy);
          copiedOk = true;
        } catch {}
        if (copiedOk && relX >= 0 && relX < sw && relY >= 0 && relY < sh) {
          gFull.SmoothingMode = SmoothingMode.AntiAlias;
          using (Pen whitePen = new Pen(Color.White, 3f)) {
            gFull.DrawEllipse(whitePen, relX - 11, relY - 11, 22, 22);
          }
          using (Pen redPen = new Pen(Color.FromArgb(239, 68, 68), 2f)) {
            gFull.DrawEllipse(redPen, relX - 9, relY - 9, 18, 18);
            gFull.DrawLine(redPen, relX - 14, relY, relX + 14, relY);
            gFull.DrawLine(redPen, relX, relY - 14, relX, relY + 14);
          }
          using (SolidBrush redBrush = new SolidBrush(Color.FromArgb(239, 68, 68))) {
            gFull.FillEllipse(redBrush, relX - 2, relY - 2, 5, 5);
          }
        }
      }
      using (Bitmap scaled = new Bitmap(dstW, dstH, PixelFormat.Format24bppRgb)) {
        using (Graphics gScaled = Graphics.FromImage(scaled)) {
          gScaled.InterpolationMode = InterpolationMode.Bilinear;
          gScaled.CompositingQuality = CompositingQuality.HighSpeed;
          gScaled.PixelOffsetMode = PixelOffsetMode.HighSpeed;
          gScaled.DrawImage(full, 0, 0, dstW, dstH);
        }
        int idx = 0;
        for (int gy = 0; gy < 8; gy++) {
          int py = Math.Min(dstH - 1, (gy * dstH + dstH / 2) / 8);
          for (int gx = 0; gx < 8; gx++) {
            int px = Math.Min(dstW - 1, (gx * dstW + dstW / 2) / 8);
            Color c = scaled.GetPixel(px, py);
            sig[idx++] = (byte)((c.R * 3 + c.G * 4 + c.B) >> 3);
          }
        }
        using (MemoryStream ms = new MemoryStream(80 * 1024)) {
          ImageCodecInfo codec = GetJpegCodec();
          if (codec != null) {
            using (EncoderParameters ep = new EncoderParameters(1)) {
              ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, jpegQuality);
              scaled.Save(ms, codec, ep);
            }
          } else {
            scaled.Save(ms, ImageFormat.Jpeg);
          }
          dataUrl = "data:image/jpeg;base64," + Convert.ToBase64String(ms.ToArray());
        }
      }
    }

    SkydiveScreenFrame snap = new SkydiveScreenFrame();
    snap.DataUrl = dataUrl;
    snap.LumaSig = sig;
    snap.ScreenWidth = sw;
    snap.ScreenHeight = sh;
    snap.CursorX = Math.Max(0, Math.Min(sw, relX));
    snap.CursorY = Math.Max(0, Math.Min(sh, relY));
    snap.CaptureOk = copiedOk;
    snap.CapturedUtc = DateTime.UtcNow;
    return snap;
  }

  public static int ComputeFrameDiff(byte[] a, byte[] b) {
    if (a == null || b == null || a.Length != 64 || b.Length != 64) return 999;
    int sum = 0;
    for (int i = 0; i < 64; i++) {
      int d = (int)a[i] - (int)b[i];
      sum += d < 0 ? -d : d;
    }
    return sum / 64;
  }

  private static Point NormToScreenPoint(double nx, double ny) {
    Rectangle bounds = Screen.PrimaryScreen.Bounds;
    double cx = Math.Max(0.0, Math.Min(1000.0, nx));
    double cy = Math.Max(0.0, Math.Min(1000.0, ny));
    int px = bounds.Left + (int)Math.Round((cx / 1000.0) * (double)Math.Max(1, bounds.Width - 1));
    int py = bounds.Top + (int)Math.Round((cy / 1000.0) * (double)Math.Max(1, bounds.Height - 1));
    return new Point(px, py);
  }

  public static void MoveCursorNorm(double nx, double ny) {
    Point pt = NormToScreenPoint(nx, ny);
    SetCursorPos(pt.X, pt.Y);
  }

  public static void ClickCursorNorm(double nx, double ny, string button, int clicks) {
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;

    ReleaseStuckModifiers();
    Point pt = NormToScreenPoint(nx, ny);
    SetCursorPos(pt.X, pt.Y);
    System.Threading.Thread.Sleep(18);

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
      if (i > 0) System.Threading.Thread.Sleep(52);
      mouse_event(downFlag, 0, 0, 0, UIntPtr.Zero);
      System.Threading.Thread.Sleep(24);
      mouse_event(upFlag, 0, 0, 0, UIntPtr.Zero);
    }
  }

  public static void DragCursorNorm(double fx, double fy, double tx, double ty) {
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    ReleaseStuckModifiers();
    Point p0 = NormToScreenPoint(fx, fy);
    Point p1 = NormToScreenPoint(tx, ty);
    SetCursorPos(p0.X, p0.Y);
    System.Threading.Thread.Sleep(25);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    int steps = 8;
    for (int s = 1; s <= steps; s++) {
      int ix = p0.X + ((p1.X - p0.X) * s) / steps;
      int iy = p0.Y + ((p1.Y - p0.Y) * s) / steps;
      SetCursorPos(ix, iy);
      System.Threading.Thread.Sleep(14);
    }
    System.Threading.Thread.Sleep(20);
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
        System.Text.StringBuilder sb = new System.Text.StringBuilder(128);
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
    if (!t.Contains("://") && !t.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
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
      System.Threading.Thread.Sleep(18);
      keybd_event(mainVk, mainScan, upFl, UIntPtr.Zero);
    }
    for (int i = mods.Count - 1; i >= 0; i--) {
      byte scan = (byte)MapVirtualKey(mods[i], 0);
      uint fl = (modExt[i] ? KEYEVENTF_EXTENDEDKEY : 0u) | KEYEVENTF_KEYUP;
      keybd_event(mods[i], scan, fl, UIntPtr.Zero);
    }
  }

  public void Dispose() {
    try { StopRecording(); } catch {}
    if (this.Handle != IntPtr.Zero) this.DestroyHandle();
  }
}

public sealed class SkydiveHttpJob {
  public volatile bool Completed;
  public int StatusCode;
  public byte[] ResponseBytes;
  public string ErrorMessage;
  public string JobKind;
  public object Tag;
  public DateTime StartedUtc;

  public static SkydiveHttpJob StartPost(string jobKind, string url, string token, string origin, string contentType, string voiceMode, byte[] body, int timeoutMs, object tag) {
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
        if (!string.IsNullOrEmpty(contentType)) req.ContentType = contentType;
        if (!string.IsNullOrEmpty(token)) req.Headers["X-Skydive-Token"] = token;
        if (!string.IsNullOrEmpty(origin)) req.Headers["Origin"] = origin;
        if (!string.IsNullOrEmpty(voiceMode)) req.Headers["X-Voice-Mode"] = voiceMode;
        byte[] payload = body ?? new byte[0];
        req.ContentLength = payload.Length;
        using (Stream reqStream = req.GetRequestStream()) {
          if (payload.Length > 0) reqStream.Write(payload, 0, payload.Length);
        }
        using (System.Net.HttpWebResponse resp = (System.Net.HttpWebResponse)req.GetResponse())
        using (Stream respStream = resp.GetResponseStream())
        using (MemoryStream ms = new MemoryStream()) {
          if (respStream != null) respStream.CopyTo(ms);
          job.StatusCode = (int)resp.StatusCode;
          job.ResponseBytes = ms.ToArray();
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

$script:agentLiveOpen       = $false
$script:agentStepBusy       = $false
$script:agentAbortRequested = $false
$script:pendingHttpJob      = $null
$script:screenRing          = New-Object System.Collections.Generic.List[object]
$script:agentHistory        = New-Object System.Collections.Generic.List[string]
$script:nextStepTimer       = $null

$script:voicePill = New-Object SkydiveHudPill
$script:voicePill.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#10211C')
$script:voicePill.Size = New-Object System.Drawing.Size(560, 44)

$script:pillDot = New-Object System.Windows.Forms.Panel
$script:pillDot.Size = New-Object System.Drawing.Size(10, 10)
$script:pillDot.Location = New-Object System.Drawing.Point(15, 17)
$script:pillDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#10B981')

$script:pillTitle = New-Object System.Windows.Forms.Label
$script:pillTitle.Location = New-Object System.Drawing.Point(33, 12)
$script:pillTitle.Size = New-Object System.Drawing.Size(412, 20)
$script:pillTitle.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#F2F4EF')
$script:pillTitle.Font = New-Object System.Drawing.Font('Segoe UI', 9.25, [System.Drawing.FontStyle]::Bold)
$script:pillTitle.Text = 'Skydive Desktop Agent'

$script:pillRunNow = New-Object System.Windows.Forms.Label
$script:pillRunNow.Location = New-Object System.Drawing.Point(450, 9)
$script:pillRunNow.Size = New-Object System.Drawing.Size(48, 26)
$script:pillRunNow.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$script:pillRunNow.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#FEF3C7')
$script:pillRunNow.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#78350F')
$script:pillRunNow.Font = New-Object System.Drawing.Font('Segoe UI', 8.25, [System.Drawing.FontStyle]::Bold)
$script:pillRunNow.Cursor = [System.Windows.Forms.Cursors]::Hand
$script:pillRunNow.Text = 'Chạy'
$script:pillRunNow.Visible = $false

$script:pillClose = New-Object System.Windows.Forms.Label
$script:pillClose.Location = New-Object System.Drawing.Point(503, 9)
$script:pillClose.Size = New-Object System.Drawing.Size(48, 26)
$script:pillClose.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$script:pillClose.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#A7F3D0')
$script:pillClose.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#1B372E')
$script:pillClose.Font = New-Object System.Drawing.Font('Segoe UI', 8.5, [System.Drawing.FontStyle]::Bold)
$script:pillClose.Cursor = [System.Windows.Forms.Cursors]::Hand
$script:pillClose.Text = 'Đóng'

$script:pillBody = New-Object System.Windows.Forms.Label
$script:pillBody.Location = New-Object System.Drawing.Point(15, 42)
$script:pillBody.Size = New-Object System.Drawing.Size(530, 118)
$script:pillBody.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#E2E8F0')
$script:pillBody.Font = New-Object System.Drawing.Font('Segoe UI', 9.0, [System.Drawing.FontStyle]::Regular)
$script:pillBody.Visible = $false

$script:voicePill.Controls.AddRange(@($script:pillDot, $script:pillTitle, $script:pillRunNow, $script:pillClose, $script:pillBody))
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
$script:screenStreamTimer.Interval = 250
$script:screenStreamTimer.Add_Tick({
  if (-not $script:agentLiveOpen) {
    $script:screenStreamTimer.Stop()
    $script:screenRing.Clear()
    return
  }
  try {
    $snap = [SkydiveNative]::CaptureScreenSnapshot(1280, 68)
    if ($snap -and $snap.CaptureOk -and $snap.DataUrl) {
      $script:screenRing.Add($snap)
      while ($script:screenRing.Count -gt 6) {
        $script:screenRing.RemoveAt(0)
      }
    }
  } catch {}
})

function Get-RollingAgentFrames([switch]$ForceFresh) {
  $latest = $null
  if (-not $ForceFresh -and $script:screenRing.Count -gt 0) {
    $cand = $script:screenRing[$script:screenRing.Count - 1]
    if (([DateTime]::UtcNow - $cand.CapturedUtc).TotalMilliseconds -le 180) {
      $latest = $cand
    }
  }
  if (-not $latest) {
    $fresh = [SkydiveNative]::CaptureScreenSnapshot(1280, 68)
    if ($fresh -and $fresh.CaptureOk) {
      $latest = $fresh
      if ($script:agentLiveOpen) {
        $script:screenRing.Add($latest)
        while ($script:screenRing.Count -gt 6) { $script:screenRing.RemoveAt(0) }
      }
    } elseif ($script:screenRing.Count -gt 0) {
      $latest = $script:screenRing[$script:screenRing.Count - 1]
    } else {
      $latest = $fresh
    }
  }
  $framesOut = @()
  if ($script:screenRing.Count -ge 2) {
    $olderIdx = [Math]::Max(0, $script:screenRing.Count - 4)
    $older = $script:screenRing[$olderIdx]
    if ($older -and $older -ne $latest) {
      $diff = [SkydiveNative]::ComputeFrameDiff($older.LumaSig, $latest.LumaSig)
      if ($diff -ge 7) {
        $framesOut += [string]$older.DataUrl
      }
    }
  }
  $framesOut += [string]$latest.DataUrl
  return @{
    Frames = $framesOut
    Latest = $latest
  }
}

function Show-VoicePill([string]$Headline, [string]$DotHex = '#10B981', [string]$DetailBody = '', [int]$AutoHideMs = 0) {
  $script:pillHideTimer.Stop()
  $script:pillDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml($DotHex)
  $script:pillTitle.Text = $Headline
  $showRunBtn = ($script:agentLiveOpen -and $script:voiceNative.IsRecording -and -not $script:agentStepBusy)
  $script:pillRunNow.Visible = $showRunBtn
  $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $pillW = 560
  $titleW = if ($showRunBtn) { 410 } else { 462 }
  if ($DetailBody -and $DetailBody.Length -gt 0) {
    $script:voicePill.Size = New-Object System.Drawing.Size($pillW, 174)
    $script:pillTitle.Size = New-Object System.Drawing.Size($titleW, 20)
    $script:pillRunNow.Location = New-Object System.Drawing.Point(449, 9)
    $script:pillClose.Location = New-Object System.Drawing.Point(502, 9)
    $script:pillClose.Text = if ($script:agentStepBusy) { 'Dừng' } elseif ($script:agentLiveOpen) { 'Tắt' } else { 'Đóng' }
    $script:pillBody.Size = New-Object System.Drawing.Size(530, 120)
    $script:pillBody.Text = $DetailBody
    $script:pillBody.Visible = $true
  } else {
    $script:voicePill.Size = New-Object System.Drawing.Size($pillW, 44)
    $script:pillTitle.Size = New-Object System.Drawing.Size($titleW, 20)
    $script:pillRunNow.Location = New-Object System.Drawing.Point(449, 9)
    $script:pillClose.Location = New-Object System.Drawing.Point(502, 9)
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

function Complete-PendingHttpJob($Job) {
  $kind = [string]$Job.JobKind
  $tag = $Job.Tag

  if ($kind -eq 'transcribe_agent') {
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
      Invoke-LiveAgentStep -Goal $txt -Step 1 -InitialFramePack $tag.FramePack
    } catch {
      Start-LiveAgentListening 'Không đọc được văn bản giọng nói - Đang tiếp tục nghe...'
    }
    return
  }

  if ($kind -eq 'agent_step') {
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
      if ($script:agentLiveOpen) { Start-LiveAgentListening 'Đã dừng thao tác hiện tại - Sẵn sàng nghe lệnh mới.' }
      return
    }
    if ($Job.StatusCode -ne 200 -or -not $Job.ResponseBytes -or $Job.ResponseBytes.Length -eq 0) {
      $script:cachedToken = $null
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
      $rawResp = [System.Text.Encoding]::UTF8.GetString($Job.ResponseBytes)
      $plan = $rawResp | ConvertFrom-Json
      if (-not $plan -or -not $plan.ok) {
        $errTxt = if ($plan -and $plan.error) { [string]$plan.error } else { 'Không phân tích được màn hình.' }
        Start-LiveAgentListening $errTxt
        return
      }
      $curGoal = [string]$tag.Goal
      $curStep = [int]$tag.Step
      $replyTxt = if ($plan.reply) { ([string]$plan.reply).Trim() } else { '' }
      $acts = if ($plan.actions) { @($plan.actions) } else { @() }

      if ($acts.Count -gt 0) {
        Show-VoicePill "Đang thao tác trên máy (Bước $curStep)..." '#10B981' $(if ($replyTxt) { $replyTxt } else { "Đã nghe: $curGoal" }) 0
        [System.Windows.Forms.Application]::DoEvents()
        $execSum = Invoke-Win32AgentActions $acts
        if ($execSum) {
          $script:agentHistory.Add("B${curStep}: $execSum")
        }
      }

      if ($script:agentAbortRequested -or -not $script:agentLiveOpen) {
        if ($script:agentLiveOpen) { Start-LiveAgentListening 'Đã dừng thao tác hiện tại - Sẵn sàng nghe lệnh mới.' }
        return
      }

      $isDone = ($plan.done -eq $true) -or ($acts.Count -eq 0) -or ($curStep -ge 3)
      if (-not $isDone) {
        if ($script:nextStepTimer) {
          try { $script:nextStepTimer.Stop(); $script:nextStepTimer.Dispose() } catch {}
        }
        $nt = New-Object System.Windows.Forms.Timer
        $nt.Interval = 320
        $nt.Tag = @{ Goal = $curGoal; NextStep = ($curStep + 1) }
        $nt.Add_Tick({
          param($ts, $te)
          $info = $ts.Tag
          $ts.Stop()
          $ts.Dispose()
          $script:nextStepTimer = $null
          Invoke-LiveAgentStep -Goal ([string]$info.Goal) -Step ([int]$info.NextStep)
        })
        $script:nextStepTimer = $nt
        $nt.Start()
      } else {
        Update-TrayState
        $script:voiceNative.CooldownMs = 550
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
$script:recClockTimer.Interval = 80
$script:recClockTimer.Add_Tick({
  if ($null -ne $script:pendingHttpJob) {
    $job = $script:pendingHttpJob
    if ($job.Completed) {
      $script:pendingHttpJob = $null
      Complete-PendingHttpJob $job
      return
    }
    $elSec = [Math]::Round(([DateTime]::UtcNow - $job.StartedUtc).TotalSeconds, 1).ToString('0.0')
    if ($job.JobKind -eq 'transcribe_agent') {
      $script:pillTitle.Text = "Đang nhận diện giọng nói (${elSec}s)..."
    } elseif ($job.JobKind -eq 'agent_step') {
      $stNum = if ($job.Tag -and $job.Tag.Step) { [int]$job.Tag.Step } else { 1 }
      $fcNum = if ($job.Tag -and $job.Tag.FrameCount) { [int]$job.Tag.FrameCount } else { 1 }
      $script:pillTitle.Text = "Bước $stNum ($fcNum khung 720p) | Đang phân tích màn hình (${elSec}s)..."
    } elseif ($job.JobKind -eq 'transcribe_classic') {
      $script:pillTitle.Text = "Đang xử lý giọng nói (${elSec}s)..."
    }
    return
  }

  if ($script:agentLiveOpen) {
    if ($script:agentStepBusy) { return }
    if (-not $script:voiceNative.IsRecording) { return }
    if ($script:voiceNative.ConsumeVadTriggered()) {
      Submit-LiveAgentUtterance
      return
    }
    $hk = $script:hotkeyPreset
    $fc = $script:screenRing.Count
    if ($script:voiceNative.HasSpoken) {
      $script:pillDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#EF4444')
      $script:pillTitle.Text = "ĐANG NGHE TRỰC TIẾP (Quay 4 FPS - $fc khung) | Ngừng ~1.1s hoặc bấm $hk để chạy"
      if (-not $script:pillRunNow.Visible) {
        $script:pillRunNow.Visible = $true
        $script:pillTitle.Size = New-Object System.Drawing.Size(410, 20)
      }
    } else {
      $script:pillDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#10B981')
      $script:pillTitle.Text = "LIVE SKYDIVE AGENT (Quay 4 FPS) | Hãy nói yêu cầu... ($hk / Esc tắt)"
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

function Invoke-Win32AgentActions($Actions) {
  if (-not $Actions) { return '' }
  $summaries = New-Object System.Collections.Generic.List[string]
  $prevClip = $null
  $clipTouched = $false
  foreach ($a in @($Actions)) {
    if ($script:agentAbortRequested -or -not $script:agentLiveOpen) { break }
    $kind = if ($a.kind) { ([string]$a.kind).Trim().ToLowerInvariant() } else { '' }
    $argStr = if ($null -ne $a.arg) { [string]$a.arg } else { '' }
    $numVal = if ($null -ne $a.num) { [int]$a.num } else { 0 }
    switch ($kind) {
      'click' {
        [SkydiveNative]::ClickCursorNorm([double]$a.x, [double]$a.y, 'left', 1)
        $summaries.Add("click($([int]$a.x),$([int]$a.y))")
        Start-Sleep -Milliseconds 45
      }
      'right_click' {
        [SkydiveNative]::ClickCursorNorm([double]$a.x, [double]$a.y, 'right', 1)
        $summaries.Add("right_click($([int]$a.x),$([int]$a.y))")
        Start-Sleep -Milliseconds 45
      }
      'double_click' {
        [SkydiveNative]::ClickCursorNorm([double]$a.x, [double]$a.y, 'left', 2)
        $summaries.Add("double_click($([int]$a.x),$([int]$a.y))")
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
        $d = if ($numVal -ne 0) { $numVal } else { -4 }
        [SkydiveNative]::ScrollCursorNorm([double]$a.x, [double]$a.y, $d)
        $summaries.Add("scroll($d @ $([int]$a.x),$([int]$a.y))")
        Start-Sleep -Milliseconds 45
      }
      { $_ -eq 'type' -or $_ -eq 'type_enter' } {
        $sendEnter = ($kind -eq 'type_enter')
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
          $summaries.Add("type('$shortT', enter=$sendEnter)")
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
        $wMs = if ($numVal -gt 0) { [Math]::Max(40, [Math]::Min(2500, $numVal)) } else { 250 }
        $summaries.Add("wait(${wMs}ms)")
        Start-Sleep -Milliseconds $wMs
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
  $script:pendingHttpJob = $null
  $script:agentStepBusy = $false
  $script:voiceBusy = $false
  $script:agentAbortRequested = $false
  $script:voiceNative.VadAutoStopEnabled = $true
  if (-not $script:screenStreamTimer.Enabled) {
    try {
      $initSnap = [SkydiveNative]::CaptureScreenSnapshot(1280, 68)
      if ($initSnap -and $initSnap.CaptureOk) { $script:screenRing.Add($initSnap) }
    } catch {}
    $script:screenStreamTimer.Start()
  }
  if (-not $script:voiceNative.IsRecording) {
    if (-not $script:voiceNative.StartRecording()) {
      $script:agentLiveOpen = $false
      $script:screenStreamTimer.Stop()
      Show-VoicePill 'Không mở được Microphone trên Windows' '#EF4444' '' 2800
      return
    }
  }
  $script:voiceRecStartedAt = [DateTime]::UtcNow
  try { [void][SkydiveNative]::RegisterHotKey($script:voiceNative.Handle, $script:HOTKEY_ID_ESC, 0x4000, 0x1B) } catch {}
  $hk = $script:hotkeyPreset
  Show-VoicePill "LIVE SKYDIVE AGENT (Quay 4 FPS) | Hãy nói yêu cầu... ($hk / Esc tắt)" '#10B981' $DetailBody 0
  if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
  $miTrigger.Text = "Tắt Live Skydive Agent ($hk)"
}

function Stop-LiveAgentSession([string]$ReasonMsg = 'Đã tắt phiên Live Skydive Agent') {
  $script:agentAbortRequested = $true
  $script:pendingHttpJob = $null
  $script:agentLiveOpen = $false
  $script:agentStepBusy = $false
  $script:voiceBusy = $false
  if ($script:nextStepTimer) {
    try { $script:nextStepTimer.Stop(); $script:nextStepTimer.Dispose() } catch {}
    $script:nextStepTimer = $null
  }
  $script:recClockTimer.Stop()
  $script:screenStreamTimer.Stop()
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

function Invoke-LiveAgentStep([string]$Goal, [int]$Step = 1, $InitialFramePack = $null) {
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

  $pack = if ($InitialFramePack) { $InitialFramePack } else { Get-RollingAgentFrames -ForceFresh }
  $snap = $pack.Latest
  $goalShort = if ($Goal.Length -gt 44) { $Goal.Substring(0, 44) + '...' } else { $Goal }
  $frameCnt = @($pack.Frames).Count
  Show-VoicePill "Bước $Step ($frameCnt khung 720p) | Đang xử lý: $goalShort" '#F59E0B' "Đã nghe: `"$Goal`"" 0

  $bodyObj = @{
    goal         = $Goal
    step         = $Step
    maxSteps     = 3
    screenWidth  = [int]$snap.ScreenWidth
    screenHeight = [int]$snap.ScreenHeight
    cursorX      = [int]$snap.CursorX
    cursorY      = [int]$snap.CursorY
    frames       = @($pack.Frames)
    history      = @($script:agentHistory)
  }
  $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes(($bodyObj | ConvertTo-Json -Depth 6 -Compress))
  $stepTag = @{ Goal = $Goal; Step = $Step; FrameCount = $frameCnt }
  $script:pendingHttpJob = [SkydiveHttpJob]::StartPost('agent_step', "$baseUrl/api/voice/agent-step", $token, $baseUrl, 'application/json; charset=utf-8', '', $jsonBytes, 45000, $stepTag)
  if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
}

function Submit-LiveAgentUtterance {
  if (-not $script:agentLiveOpen -or $script:agentStepBusy) { return }
  $wavBytes = $script:voiceNative.StopRecording()
  $framePack = Get-RollingAgentFrames
  if (-not $wavBytes -or $wavBytes.Length -lt 1600) {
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

  $utterTag = @{ FramePack = $framePack }
  $script:pendingHttpJob = [SkydiveHttpJob]::StartPost('transcribe_agent', "$baseUrl/api/voice/transcribe", $token, $baseUrl, 'audio/wav', 'agent', $wavBytes, 25000, $utterTag)
  if (-not $script:recClockTimer.Enabled) { $script:recClockTimer.Start() }
}

function Start-VoiceCapture {
  if ($script:voiceMode -eq 'agent') {
    if ($script:agentLiveOpen) { return }
    $script:agentLiveOpen = $true
    $script:screenRing.Clear()
    $script:agentHistory.Clear()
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
  $script:pendingHttpJob = [SkydiveHttpJob]::StartPost('transcribe_classic', "$baseUrl/api/voice/transcribe", $token, $baseUrl, 'audio/wav', $script:voiceMode, $wavBytes, 40000, $null)
  $script:recClockTimer.Start()
}

function Toggle-VoiceCapture {
  if ($script:voiceMode -eq 'agent') {
    if ($script:agentLiveOpen) {
      if (-not $script:agentStepBusy -and $script:voiceNative.IsRecording -and $script:voiceNative.HasSpoken) {
        Submit-LiveAgentUtterance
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

$script:pillRunNow.Add_Click({
  if ($script:agentLiveOpen -and $script:voiceNative.IsRecording -and -not $script:agentStepBusy) {
    Submit-LiveAgentUtterance
  }
})

$script:pillClose.Add_Click({
  if ($script:agentLiveOpen) {
    if ($script:agentStepBusy) {
      $script:agentAbortRequested = $true
      $script:pendingHttpJob = $null
      if ($script:nextStepTimer) {
        try { $script:nextStepTimer.Stop(); $script:nextStepTimer.Dispose() } catch {}
        $script:nextStepTimer = $null
      }
      Start-LiveAgentListening 'Đã dừng thao tác hiện tại - Sẵn sàng nghe lệnh mới.'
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

$script:voiceNative.add_HotKeyPressed({
  param($s, $hotkeyId)
  if ($hotkeyId -eq $script:HOTKEY_ID_MAIN) {
    Toggle-VoiceCapture
  } elseif ($hotkeyId -eq $script:HOTKEY_ID_ESC) {
    if ($script:agentLiveOpen) {
      if ($script:agentStepBusy) {
        $script:agentAbortRequested = $true
        $script:pendingHttpJob = $null
        if ($script:nextStepTimer) {
          try { $script:nextStepTimer.Stop(); $script:nextStepTimer.Dispose() } catch {}
          $script:nextStepTimer = $null
        }
        Start-LiveAgentListening 'Đã dừng thao tác hiện tại (Esc) - Sẵn sàng nghe lệnh mới.'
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
$miModeAgent = New-Object System.Windows.Forms.ToolStripMenuItem('Skydive Agent (Quay màn hình 4 FPS + Thao tác máy)')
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

  $tip = "Skydive Agent | $provTag | Phím $($script:hotkeyPreset)"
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
  'Skydive Desktop Agent đang chạy',
  "Bấm phím $($script:hotkeyPreset) để bật Live quay màn hình + giọng nói hoặc nháy đúp mở Bảng điều khiển.",
  [System.Windows.Forms.ToolTipIcon]::Info
)

[System.Windows.Forms.Application]::Run()

try { $timer.Dispose() } catch {}
try { if ($script:nextStepTimer) { $script:nextStepTimer.Dispose() } } catch {}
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
